//! Lectura y conversión del Markdown de los nodos.
//!
//! El mismo analizador decide qué es un enlace al indexar, al renombrar y al mostrar,
//! así que un `[[texto]]` dentro de código, de una fórmula o de un comentario nunca cuenta como
//! enlace.

use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet, HashSet},
    ops::Range,
};

use pulldown_cmark::{
    CowStr, Event, LinkType, OffsetIter, Options, Parser, Tag, TagEnd, TextMergeStream,
};
use serde::Serialize;

use crate::{
    callouts, comments, files,
    links::{Link, key},
    properties, search, tags,
};

const OPTIONS: Options = Options::ENABLE_TABLES
    .union(Options::ENABLE_STRIKETHROUGH)
    .union(Options::ENABLE_TASKLISTS)
    .union(Options::ENABLE_FOOTNOTES)
    .union(Options::ENABLE_MATH)
    .union(Options::ENABLE_WIKILINKS);

/// Destino de un enlace como aparece en el texto, sin la sección.
pub enum Written<'a> {
    /// `[[destino]]` o `![[destino]]`
    Wiki(&'a str),
    /// `[texto](destino)` o `![texto](destino)`
    File(&'a str),
}

/// Dónde están las propiedades del principio de la nota, entre dos líneas `---`, y dónde empieza
/// el resto.
/// Más abajo, `---` es una línea de separación como en cualquier Markdown.
pub fn split(text: &str) -> (Range<usize>, usize) {
    let start = text.len() - text.trim_start_matches('\u{feff}').len();
    let mut lines = text[start..].split_inclusive('\n');
    let Some(first) = lines.next().filter(|line| line.trim_end() == "---") else {
        return (start..start, start);
    };
    let open = start + first.len();
    let mut at = open;
    for line in lines {
        if line.trim_end() == "---" {
            return (open..at, at + line.len());
        }
        at += line.len();
    }
    (start..start, start)
}

/// Lo que se ve al leer: el texto con sus propiedades y comentarios en blanco. Mide lo mismo, así
/// que las posiciones valen para los dos.
pub fn visible(text: &str) -> Cow<'_, str> {
    let (_, body) = split(text);
    let comments = comments::find(&text[body..]);
    if body == 0 && comments.is_empty() {
        return Cow::Borrowed(text);
    }
    let mut bytes = text.as_bytes().to_vec();
    let (properties, body) = bytes.split_at_mut(body);
    for byte in properties {
        if !matches!(byte, b'\n' | b'\r') {
            *byte = b' ';
        }
    }
    comments::hide(body, &comments);
    Cow::Owned(String::from_utf8(bytes).expect("solo se borran caracteres enteros"))
}

/// Lee lo visible de una nota. Cada elemento lleva su posición en el texto.
fn read(visible: &str) -> OffsetIter<'_> {
    Parser::new_ext(visible, OPTIONS).into_offset_iter()
}

/// Como `read`, sin posiciones y con cada texto de una pieza.
pub fn parse(visible: &str) -> impl Iterator<Item = Event<'_>> {
    TextMergeStream::new(read(visible).flat_map(|(event, range)| {
        match event {
            // `\#`, `\=` y `\[` no empiezan una etiqueta, un resaltado ni un recuadro: se separan
            // del texto que sigue.
            Event::Text(CowStr::Borrowed(text))
                if text.starts_with(['#', '=', '[']) && visible[..range.start].ends_with('\\') =>
            {
                let (sign, rest) = text.split_at(1);
                [
                    Some(Event::InlineHtml(sign.into())),
                    Some(Event::Text(rest.into())),
                ]
            }
            event => [Some(event), None],
        }
        .into_iter()
        .flatten()
    }))
}

/// Lo que se guarda de una nota para buscarla y relacionarla. Enlaces, etiquetas y alias, sin
/// repetir.
#[derive(Default)]
pub struct Mentions {
    /// Enlaces a nodos o archivos.
    pub links: BTreeSet<Link>,
    /// Etiquetas, con su clave.
    pub tags: BTreeMap<String, String>,
    /// Otros nombres de la nota, con su clave.
    pub aliases: BTreeMap<String, String>,
    /// Cada propiedad con sus valores: uno vacío si no tiene ninguno.
    pub properties: Vec<(String, Vec<String>)>,
    /// Cada tarea: si está hecha y sus palabras, como las deja `search::word_list`.
    pub tasks: Vec<(bool, String)>,
}

/// Lo que menciona una nota situada en `folder`.
pub fn mentions(text: &str, folder: &str) -> Mentions {
    let properties = &text[split(text).0];
    let mut links = BTreeSet::new();
    let mut found = tags::unique(tags::in_properties(properties));
    let mut literal = Literal::default();
    for event in parse(&visible(text)) {
        if !literal.follow(&event)
            && let Event::Text(text) = &event
        {
            for (key, tag) in tags::unique(tags::find(text).into_iter().map(|(_, tag)| tag)) {
                found.entry(key).or_insert(tag);
            }
        }
        links.extend(link(event, folder));
    }
    Mentions {
        links,
        tags: found,
        aliases: tags::unique(properties::values(properties, &["alias", "aliases"])),
        properties: properties::read(properties)
            .into_iter()
            .map(|property| {
                let mut values: Vec<String> = property
                    .values
                    .into_iter()
                    .map(|range| properties[range].to_owned())
                    .collect();
                if values.is_empty() {
                    values.push(String::new());
                }
                (property.name, values)
            })
            .collect(),
        tasks: tasks(text)
            .into_iter()
            .map(|task| (task.done, search::word_list(&text[task.text])))
            .collect(),
    }
}

/// El destino de un enlace escrito en una nota situada en `folder`.
fn link(event: Event<'_>, folder: &str) -> Option<Link> {
    let (link_type, dest) = destination(event)?;
    match link_type {
        LinkType::WikiLink { .. } => Link::wiki(&dest),
        _ => Link::file(&files::resolve(folder, &dest)?),
    }
}

/// Cada enlace con su posición, en orden y aunque se repitan.
pub fn written_links(text: &str, folder: &str) -> Vec<(Range<usize>, Link)> {
    let mut links: Vec<_> = read(&visible(text))
        .filter_map(|(event, range)| Some((range, link(event, folder)?)))
        .collect();
    links.sort_by_key(|(range, _)| range.start);
    links
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Heading {
    /// De 1 a 6.
    level: u8,
    text: String,
    /// Línea del texto, desde 1.
    line: usize,
}

/// Títulos de una nota, en el mismo orden en que los muestra `render`.
pub fn outline(text: &str) -> Vec<Heading> {
    let text = visible(text);
    let mut headings: Vec<Heading> = Vec::new();
    let mut inside = false;
    let (mut line, mut counted) = (1, 0);
    for (event, range) in read(&text) {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                line += text[counted..range.start].matches('\n').count();
                counted = range.start;
                inside = true;
                headings.push(Heading {
                    level: level as u8,
                    text: String::new(),
                    line,
                });
            }
            Event::End(TagEnd::Heading(_)) => {
                inside = false;
                let written = &mut headings.last_mut().unwrap().text;
                if written.contains(comments::FILLER) {
                    written.retain(|c| c != comments::FILLER);
                    *written = written.trim().to_owned();
                }
            }
            Event::Text(part) | Event::Code(part) | Event::InlineMath(part) if inside => {
                headings.last_mut().unwrap().text.push_str(&part);
            }
            Event::SoftBreak | Event::HardBreak if inside => {
                headings.last_mut().unwrap().text.push(' ');
            }
            _ => {}
        }
    }
    headings
}

/// El título al que lleva `#Apartado` o `#Apartado#Dentro`, y su posición entre todos. Sirven
/// tanto el título como está escrito como su forma en las direcciones web: `#mi-apartado`.
pub fn find_section(text: &str, section: &str) -> Option<(usize, Heading)> {
    let headings = outline(text);
    let at = position(&headings, section)?;
    headings.into_iter().nth(at).map(|heading| (at, heading))
}

/// El tramo que ocupa un apartado, con su título: llega hasta el siguiente que no va dentro.
pub fn section<'a>(text: &'a str, section: &str) -> Option<&'a str> {
    let headings = outline(text);
    let at = position(&headings, section)?;
    let Heading { level, line, .. } = headings[at];
    let next = headings[at + 1..]
        .iter()
        .find(|heading| heading.level <= level);
    let mut lines = text.split_inclusive('\n');
    let start: usize = lines.by_ref().take(line - 1).map(str::len).sum();
    let length: usize = match next {
        Some(next) => lines.take(next.line - line).map(str::len).sum(),
        None => text.len() - start,
    };
    Some(&text[start..start + length])
}

fn position(headings: &[Heading], section: &str) -> Option<usize> {
    let simple =
        |text: &str| -> Vec<String> { search::words(text).map(|(_, word)| key(word)).collect() };
    let mut found: Option<usize> = None;
    for name in section
        .split('#')
        .map(simple)
        .filter(|name| !name.is_empty())
    {
        // Lo que va detrás se busca solo dentro del apartado anterior.
        let (first, above) = found.map_or((0, 0), |at| (at + 1, headings[at].level));
        let inside = headings[first..]
            .iter()
            .take_while(|heading| heading.level > above);
        let at = first
            + inside
                .map(|h| simple(&h.text))
                .position(|text| text == name)?;
        found = Some(at);
    }
    found
}

/// Un tramo de texto corriente, donde se puede escribir un enlace.
pub struct Plain {
    pub range: Range<usize>,
    /// En una tabla, la barra de `[[nota|alias]]` se escribe `\|`.
    pub in_table: bool,
}

/// Lo que no es código, fórmula, comentario, enlace, dirección web, etiqueta, propiedad ni la
/// clase de un recuadro.
pub fn plain(text: &str) -> Vec<Plain> {
    let text = &*visible(text);
    let mut literal = Literal::default();
    let mut in_table = false;
    let mut in_quote = false;
    let mut quotes = HashSet::new();
    let mut runs: Vec<Plain> = Vec::new();
    for (event, range) in read(text) {
        match event {
            Event::Start(Tag::Table(_)) => in_table = true,
            Event::End(TagEnd::Table) => in_table = false,
            _ => {}
        }
        match event {
            Event::Start(Tag::BlockQuote(_)) => in_quote = true,
            Event::Start(Tag::Paragraph) if in_quote => {
                quotes.insert(range.start);
                in_quote = false;
            }
            _ => in_quote = false,
        }
        if literal.follow(&event) || !matches!(event, Event::Text(_)) {
            continue;
        }
        match runs.last_mut() {
            // El analizador parte el texto donde hay un signo que pudo ser formato.
            Some(last) if last.range.end == range.start => last.range.end = range.end,
            _ => runs.push(Plain { range, in_table }),
        }
    }

    let mut free = Vec::new();
    for Plain { range, in_table } in runs {
        let run = &text[range.clone()];
        let mut taken: Vec<Range<usize>> = find_urls(run)
            .chain(tags::find(run).into_iter().map(|(range, _)| range))
            .chain(comments::hidden(run))
            .collect();
        if quotes.contains(&range.start)
            && let Some(callout) = callouts::read(run)
        {
            taken.push(0..run.len() - callout.rest.len());
        }
        taken.sort_by_key(|range| range.start);
        let mut at = range.start;
        for taken in taken {
            let (start, end) = (range.start + taken.start, range.start + taken.end);
            if start > at {
                free.push(Plain {
                    range: at..start,
                    in_table,
                });
            }
            at = at.max(end);
        }
        if at < range.end {
            free.push(Plain {
                range: at..range.end,
                in_table,
            });
        }
    }
    free
}

/// Sigue si se está dentro de código o de un enlace, donde `#algo` no es una etiqueta.
#[derive(Default)]
struct Literal(usize);

impl Literal {
    fn follow(&mut self, event: &Event<'_>) -> bool {
        match event {
            Event::Start(Tag::CodeBlock(_) | Tag::Link { .. } | Tag::Image { .. }) => self.0 += 1,
            Event::End(TagEnd::CodeBlock | TagEnd::Link | TagEnd::Image) => self.0 -= 1,
            _ => {}
        }
        self.0 > 0
    }
}

fn destination(event: Event<'_>) -> Option<(LinkType, CowStr<'_>)> {
    match event {
        Event::Start(
            Tag::Link {
                link_type,
                dest_url,
                ..
            }
            | Tag::Image {
                link_type,
                dest_url,
                ..
            },
        ) => Some((link_type, dest_url)),
        _ => None,
    }
}

pub struct Rewrite {
    /// `None` si no hubo nada que cambiar.
    pub text: Option<String>,
    /// `false` si algún enlace está escrito de una forma que no se sabe cambiar.
    pub complete: bool,
}

/// Cambia el destino de los enlaces para los que `change` devuelve otro. El resto del texto,
/// incluidos alias y secciones, queda igual.
pub fn rewrite(text: &str, change: impl Fn(Written<'_>) -> Option<String>) -> Rewrite {
    let mut edits: Vec<(Range<usize>, String)> = Vec::new();
    let mut complete = true;

    for (event, range) in read(&visible(text)) {
        let Some((link_type, dest)) = destination(event) else {
            continue;
        };
        let source = &text[range.clone()];
        let (found, new) = match link_type {
            LinkType::WikiLink { .. } => {
                let found = wiki_destination(source);
                let written = found.clone().map_or("", |found| &source[found]);
                (found, change(Written::Wiki(written)))
            }
            _ => (
                inline_destination(source, &dest),
                change(Written::File(&dest)),
            ),
        };
        match (found, new) {
            (Some(found), Some(new)) => {
                edits.push((range.start + found.start..range.start + found.end, new));
            }
            (None, Some(_)) => complete = false,
            (_, None) => {}
        }
    }

    // Una imagen dentro de un enlace se lee después que él, pero está escrita antes.
    edits.sort_by_key(|(range, _)| range.start);
    let mut result = String::with_capacity(text.len());
    let mut copied = 0;
    for (range, new) in &edits {
        result.push_str(&text[copied..range.start]);
        result.push_str(new);
        copied = range.end;
    }
    result.push_str(&text[copied..]);
    Rewrite {
        text: (!edits.is_empty()).then_some(result),
        complete,
    }
}

/// Posición de `destino` en `[[destino#sección|alias]]`.
fn wiki_destination(source: &str) -> Option<Range<usize>> {
    let start = source.find("[[")? + 2;
    let end = start + source[start..].find(['|', '#', ']'])?;
    let end = start + source[start..end].trim_end_matches('\\').len();
    Some(start..end)
}

/// Posición de `destino` en `[texto](destino#sección "título")`.
fn inline_destination(source: &str, dest: &str) -> Option<Range<usize>> {
    // El texto del enlace puede contener otros: vale el que coincide con el destino leído.
    source.rmatch_indices("](").find_map(|(at, _)| {
        let rest = &source[at + 2..];
        let start = at + 2 + (rest.len() - rest.trim_start().len());
        let (start, ends): (_, &[char]) = match source[start..].strip_prefix('<') {
            Some(_) => (start + 1, &['>']),
            None => (start, &[' ', '\t', '\n', ')']),
        };
        let mut depth = 0;
        let mut escaped = false;
        let mut plain = String::new();
        for (i, c) in source[start..].char_indices() {
            if escaped && !c.is_ascii_punctuation() {
                plain.push('\\');
            }
            if c == '\\' && !escaped {
                escaped = true;
                continue;
            }
            if !escaped && ends.contains(&c) && (c != ')' || depth == 0) {
                let section = source[start..start + i].find(['#', '?']);
                return (plain == dest).then(|| start..start + section.unwrap_or(i));
            }
            if !escaped {
                depth += i32::from(c == '(') - i32::from(c == ')');
            }
            plain.push(c);
            escaped = false;
        }
        None
    })
}

/// Una casilla `- [ ]`.
pub struct Task {
    pub done: bool,
    /// Lo que va entre los corchetes.
    mark: Range<usize>,
    /// Lo que va detrás, hasta el final de la línea.
    pub text: Range<usize>,
}

/// Las tareas de una nota, en orden.
pub fn tasks(text: &str) -> Vec<Task> {
    // Casi ninguna nota tiene, y así no hay que analizarla.
    if !["[ ]", "[x]", "[X]"].iter().any(|mark| text.contains(mark)) {
        return Vec::new();
    }
    read(&visible(text))
        .filter_map(|(event, range)| {
            let Event::TaskListMarker(done) = event else {
                return None;
            };
            let open = range.start + text[range.start..].find('[')? + 1;
            let close = open + text[open..].find(']')?;
            let end = text[close..].find('\n').map_or(text.len(), |at| close + at);
            let written = text[close + 1..end].trim();
            let from = end - text[close + 1..end].trim_start().len();
            Some(Task {
                done,
                mark: open..close,
                text: from..from + written.len(),
            })
        })
        .collect()
}

/// Cambia la casilla número `index`, contando desde 0. El resto del texto queda igual.
pub fn toggle_task(text: &str, index: usize) -> Option<String> {
    let Task { done, mark, .. } = tasks(text).into_iter().nth(index)?;
    let new = if done { " " } else { "x" };
    Some([&text[..mark.start], new, &text[mark.end..]].concat())
}

/// Direcciones web escritas tal cual, sin la puntuación con la que acaba la frase.
pub fn find_urls(text: &str) -> impl Iterator<Item = Range<usize>> {
    let mut end = 0;
    text.match_indices("http").filter_map(move |(start, _)| {
        let rest = &text[start..];
        let scheme = ["https://", "http://"]
            .into_iter()
            .find(|scheme| rest.starts_with(scheme))?;
        if start < end || text[..start].ends_with(|c: char| c.is_alphanumeric()) {
            return None;
        }
        let length = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"'))
            .unwrap_or(rest.len());
        let mut url = &rest[..length];
        while let Some(shorter) = url.strip_suffix(['.', ',', ';', ':', '!', '?', '\'', ')', ']']) {
            // Un paréntesis que se abrió dentro es parte de la dirección.
            if url.ends_with(')') && url.matches('(').count() >= url.matches(')').count() {
                break;
            }
            url = shorter;
        }
        end = start + url.len();
        (url.len() > scheme.len()).then_some(start..end)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::render::tests::html;

    fn names(text: &str) -> Vec<String> {
        mentions(text, "sub")
            .links
            .into_iter()
            .map(|link| match link.folder.as_str() {
                "" => link.name,
                folder => format!("{folder}/{}", link.name),
            })
            .collect()
    }

    #[test]
    fn finds_links() {
        let text = "[[Idea]] y [[idea|otra vez]], [[Plan#Fase 1]], ![[Boceto]], [[otra/Nota.md]], \
                    [[#local]], [a](Hoja%20uno.md), ![b](../adjuntos/f.png), [c](https://x.com)";
        let expected = [
            "boceto",
            "idea",
            "plan",
            "adjuntos/f.png",
            "sub/hoja uno",
            "otra/nota",
        ];
        let mut found = names(text);
        found.sort_by_key(|name| expected.iter().position(|e| e == name));
        assert_eq!(found, expected);
    }

    #[test]
    fn finds_tags() {
        let tags = |text: &str| -> Vec<String> { mentions(text, "").tags.into_values().collect() };
        assert_eq!(
            tags(
                "# Título #uno\n\n#dos_tres (#Árbol), **#a/b-c/**. a#no `#no` #2024 ## https://x.com/#no [#no](x) [[x#no]] \\#no #árbol\n\n```\n#no\n```\n\n- #fin"
            ),
            ["a/b-c", "dos_tres", "fin", "uno", "Árbol"]
        );
        for text in [
            "---\ntags: [uno, \"dos/tres\"]\n---\n",
            "---\ntítulo: x\nTags: uno, #dos/tres\notra: no\n---\n",
            "---\ntags:\n  - uno\n  - 'dos/tres'\n  - 2024\nlista:\n  - no\n---\n",
            "\u{feff}---\r\ntags:\r\n- uno\r\n- dos/tres\r\n---\r\n",
        ] {
            assert_eq!(tags(text), ["dos/tres", "uno"], "{text}");
        }
        assert_eq!(tags("texto\n\n---\ntags: [no]\n---\n"), [""; 0]);
        assert_eq!(
            html("Es #a/b_c, `#no` \\#no"),
            "<p>Es <a href=\"#\" class=\"tag\" data-tag=\"a/b_c\">#a/b_c</a>, <code>#no</code> #no</p>\n"
        );
    }

    #[test]
    fn toggles_tasks() {
        let text =
            "---\na: 1\n---\n- [ ] uno\n  - [x] dos\n\n```\n- [ ] no\n```\n\n1. [X] tres [ ]";
        let toggled = |index| toggle_task(text, index).unwrap();
        assert_eq!(toggled(0), text.replace("[ ] uno", "[x] uno"));
        assert_eq!(toggled(1), text.replace("[x] dos", "[ ] dos"));
        assert_eq!(toggled(2), text.replace("[X] tres", "[ ] tres"));
        assert!(toggle_task(text, 3).is_none());
        let page = html(text);
        assert_eq!(page.matches(r#"<input type="checkbox""#).count(), 3);
        assert_eq!(
            page.matches(r#"<input type="checkbox" checked>"#).count(),
            2
        );
    }

    #[test]
    fn lists_headings() {
        let text = "---\na: 1\n---\n# Uno `dos` #tres\n\ntexto\n\n```\n# no\n```\n\n\
                    Con **[[Enlace|alias]]** $x$\n---\n\n> ### Citado\n\n#\n";
        let found: Vec<_> = outline(text)
            .into_iter()
            .map(|h| (h.level, h.text, h.line))
            .collect();
        let expected = [
            (1, "Uno dos #tres", 4),
            (2, "Con alias x", 12),
            (3, "Citado", 15),
            (1, "", 17),
        ];
        assert_eq!(found, expected.map(|(l, t, n)| (l, t.to_owned(), n)));
        let page = html(text);
        let shown = (1..=6).map(|level| page.matches(&format!("<h{level}")).count());
        assert_eq!(shown.sum::<usize>(), 4, "{page}");
    }

    #[test]
    fn only_the_first_lines_are_properties() {
        let text = "---\na: [[No]]\n---\nUno\n\n---\nDos [[Idea]]\n\n---\nTres";
        assert_eq!(names(text), ["idea"]);
        let page = html(text);
        assert!(
            !page.contains("No") && page.contains("Uno") && page.contains("Dos"),
            "{page}"
        );
        assert!(page.contains("<hr"), "{page}");
        let change = |_: Written<'_>| Some("Otra".to_owned());
        assert_eq!(
            rewrite(text, change).text.unwrap(),
            text.replace("[[Idea]]", "[[Otra]]")
        );
        // Sin cerrar, no son propiedades.
        assert!(html("---\na: b").contains("a: b"));
    }

    #[test]
    fn ignores_links_inside_code_and_math() {
        let text = "`[[No]]`\n\n```\n[[Tampoco]]\n```\n\n$[[x]]$\n\n[[Sí]]";
        assert_eq!(names(text), ["sí"]);
    }

    #[test]
    fn nothing_counts_inside_a_comment() {
        let text = "---\na: %%\n---\n# Uno %%#no%%\n\n%%\n# No\n\n- [ ] no [[No]] #no\n%%\n\n\
                    - [ ] sí %%y%% [[Sí]] #sí\n\n## Dos";
        assert_eq!(names(text), ["sí"]);
        assert_eq!(
            mentions(text, "").tags.into_keys().collect::<Vec<_>>(),
            ["sí"]
        );
        let headings: Vec<_> = outline(text)
            .into_iter()
            .map(|h| (h.text, h.line))
            .collect();
        assert_eq!(headings, [("Uno".to_owned(), 4), ("Dos".to_owned(), 14)]);
        assert_eq!(tasks(text).len(), 1);
        assert_eq!(
            toggle_task(text, 0).unwrap(),
            text.replace("[ ] sí", "[x] sí")
        );
        let (range, _) = written_links(text, "").remove(0);
        assert_eq!(&text[range], "[[Sí]]");
        let done = rewrite(text, |_| Some("N".into()));
        assert_eq!(done.text.unwrap(), text.replace("[[Sí]]", "[[N]]"));
        let free: Vec<&str> = plain(text)
            .into_iter()
            .map(|run| &text[run.range])
            .collect();
        assert_eq!(free.concat(), "Uno sí %  Dos");
    }

    #[test]
    fn the_kind_of_a_callout_is_not_plain_text() {
        let free = |text: &str| -> String {
            plain(text)
                .into_iter()
                .map(|run| &text[run.range])
                .collect()
        };
        assert_eq!(
            free("> [!nota]- una nota\n> > [!tip]\n> > otra"),
            "una notaotra"
        );
        assert_eq!(free("> a\n> [!nota]\n\n[!nota]"), "a[!nota][!nota]");
    }

    #[test]
    fn cuts_sections() {
        let text = "---\na: 1\n---\nx\n# Uno\n1\n## Dos\n2\n### Tres\n3\n## Cuatro\n4\n# Cinco\n5";
        for (name, expected) in [
            ("uno", "# Uno\n1\n## Dos\n2\n### Tres\n3\n## Cuatro\n4\n"),
            ("uno#dos", "## Dos\n2\n### Tres\n3\n"),
            ("Tres", "### Tres\n3\n"),
            ("cinco", "# Cinco\n5"),
        ] {
            assert_eq!(section(text, name), Some(expected), "{name}");
        }
        assert_eq!(section(text, "Seis"), None);
    }

    #[test]
    fn rewrites_only_the_destination() {
        let text = "[[Idea]], [[idea|alias]], [[sub/Idea#Parte]], ![[Idea]], `[[Idea]]`, [[Ideas]], \
                    [Idea](Idea.md), [x [y]](<Idea.md> \"Idea.md\"), [![m](m.png)](Idea.md#Parte), [[Ñ]]\n\n\
                    | a |\n|---|\n| [[Idea\\|alias]] |";
        let change = |link: Written<'_>| match link {
            Written::Wiki(path) if Link::wiki(path)?.name == "idea" => Some("N".to_owned()),
            Written::File(path) if path.starts_with("Idea.md") => Some("N.md".into()),
            Written::File("m.png") => Some("n.png".into()),
            _ => None,
        };
        let done = rewrite(text, change);
        assert!(done.complete);
        assert_eq!(
            done.text.unwrap(),
            "[[N]], [[N|alias]], [[N#Parte]], ![[N]], `[[Idea]]`, [[Ideas]], \
             [Idea](N.md), [x [y]](<N.md> \"Idea.md\"), [![m](n.png)](N.md#Parte), [[Ñ]]\n\n\
             | a |\n|---|\n| [[N\\|alias]] |"
        );
        assert!(rewrite(text, |_| None).text.is_none());

        let reference = rewrite("[a][1]\n\n[1]: Idea.md", change);
        assert!(reference.text.is_none() && !reference.complete);
    }

    #[test]
    fn rewrites_destinations_with_parentheses_and_escapes() {
        for (text, expected) in [
            ("[a](b(1).md)", "[a](N)"),
            (r"[a](b\(1.md)", "[a](N)"),
            ("[a]( b%20c.md )", "[a]( N )"),
            ("[a](b.md) [c](d.md)", "[a](N) [c](N)"),
        ] {
            let done = rewrite(text, |_| Some("N".into()));
            assert_eq!(done.text.as_deref(), Some(expected), "{text}");
        }
    }

    #[test]
    fn links_to_sections() {
        let out = html(
            "[[Idea#Uno]] [[Idea#Uno#Dos|x]] [[#Aquí \"]] [a](#aqu%C3%AD) [b](sub/Idea.md#a%20b) [[Idea]] [c](#)",
        );
        for section in [
            r#"data-node="7" data-section="Uno">"#,
            r#"data-node="7" data-section="Uno#Dos">x<"#,
            r#"data-node="1" data-section="Aquí &quot;">"#,
            r#"data-node="1" data-section="aquí">a<"#,
            r#"data-node="7" data-section="a b">b<"#,
            r#"data-node="7">Idea<"#,
            r#"data-node="1">c<"#,
        ] {
            assert!(out.contains(section), "falta {section}: {out}");
        }

        let text =
            "---\na: 1\n---\n# Mi **idea**: uno\n## Detalle\n# Otra\n## Detalle\n### Más\n## Fin";
        let found = |section| find_section(text, section).map(|(at, heading)| (at, heading.line));
        assert_eq!(found("Mi idea: uno"), Some((0, 4)));
        assert_eq!(found("mi-idea-uno"), Some((0, 4)));
        assert_eq!(found("detalle"), Some((1, 5)));
        assert_eq!(found("Otra#Detalle"), Some((3, 7)));
        assert_eq!(found("Otra#Más"), Some((4, 8)));
        assert_eq!(found("Detalle#Fin"), None);
        assert_eq!(
            (found("^bloque"), found(""), found("##")),
            (None, None, None)
        );
    }
}
