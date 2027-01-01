//! Convierte el Markdown de los nodos en HTML seguro: el HTML escrito en la nota se muestra como
//! texto y solo se aceptan enlaces web, de correo o a archivos de la propia bóveda.
//!
//! La interfaz completa lo que depende de ella usando estos atributos:
//! `data-node` (abrir nodo, por el apartado `data-section`), `data-new` (crear nodo), `data-url`
//! (abrir web), `data-file` (abrir o mostrar archivo), `data-tag` (buscar etiqueta) y
//! `data-callout` (clase de un recuadro). Las casillas salen en el mismo orden que cuenta
//! `toggle_task`, sin contar las de las notas incrustadas, que van dentro de `.embed`.

use std::{iter::Peekable, ops::Range};

use percent_encoding::percent_decode_str;
use pulldown_cmark::{Event, LinkType, Tag, TagEnd, html};

use crate::{
    callouts, comments, files,
    markdown::{Written, find_urls, parse, visible},
    tags,
};

/// A qué apunta un enlace.
pub enum Target {
    Node(i64),
    /// Archivo de la bóveda, con su ruta relativa a ella.
    File(String),
    Missing,
}

/// Lo que hace falta saber del resto de la bóveda para mostrar una nota.
pub trait Notes {
    fn resolve(&self, link: Written<'_>) -> Target;
    /// Otra nota, o uno de sus apartados, ya en HTML. `None` si aquí solo puede ir su enlace.
    fn embed(&self, id: i64, section: &str) -> Option<String>;
}

pub fn render(text: &str, notes: &impl Notes) -> String {
    let text = visible(text);
    let mut page = Page {
        notes,
        events: Vec::new(),
        open: vec![Level::default()],
    };
    let mut events = parse(&text).peekable();
    while let Some(event) = events.next() {
        page.add(event, &mut events);
    }
    let mut output = String::with_capacity(text.len() * 3 / 2);
    html::push_html(&mut output, page.events.into_iter());
    if text.contains(comments::FILLER) {
        output.retain(|c| c != comments::FILLER);
    }
    output
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Kind {
    Paragraph,
    Item,
    /// La primera línea de un recuadro.
    Title,
    Code,
    #[default]
    Other,
}

/// Un elemento que aún no ha terminado.
#[derive(Default)]
struct Level {
    kind: Kind,
    /// Está dentro de un enlace, donde no puede haber otros.
    in_link: bool,
    /// Con qué se cierra, si no es con su etiqueta de siempre.
    close: Option<&'static str>,
    /// Dónde está el `==` que puede abrir un resaltado.
    mark: Option<usize>,
    /// Acaba de mostrarse una nota incrustada. En un párrafo, obligó a cerrarlo.
    after_embed: bool,
}

struct Page<'a, N> {
    notes: &'a N,
    events: Vec<Event<'a>>,
    /// De fuera a dentro. El primero es la propia página.
    open: Vec<Level>,
}

impl<'a, N: Notes> Page<'a, N> {
    fn level(&mut self) -> &mut Level {
        self.open
            .last_mut()
            .expect("la página siempre está abierta")
    }

    fn raw(&mut self, html: impl Into<String>) {
        self.events.push(Event::InlineHtml(html.into().into()));
    }

    /// `rest` es lo que sigue.
    fn add(&mut self, event: Event<'a>, rest: &mut Peekable<impl Iterator<Item = Event<'a>>>) {
        if self.level().after_embed {
            match &event {
                Event::SoftBreak | Event::HardBreak => return,
                Event::Text(text) if is_blank(text) => return,
                Event::End(TagEnd::Paragraph) => {
                    self.open.pop();
                    return;
                }
                // Puede ser otra nota incrustada.
                Event::Start(Tag::Image { .. }) => {}
                _ => self.resume(),
            }
        }
        match event {
            Event::Text(text) if self.level().kind != Kind::Code => {
                let followed = !matches!(
                    rest.peek(),
                    None | Some(Event::SoftBreak | Event::HardBreak | Event::End(_))
                );
                self.text(&text, followed);
            }
            Event::Start(Tag::Image {
                link_type,
                dest_url,
                ..
            }) => {
                let alt = text_until_image_end(rest);
                self.image(link_type, &dest_url, &alt);
            }
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            }) => {
                let (open, close) = link(link_type, &dest_url, self.notes);
                self.raw(open);
                self.open.push(Level {
                    in_link: true,
                    close: Some(close),
                    ..Level::default()
                });
            }
            Event::Start(tag) => {
                let kind = match tag {
                    Tag::Paragraph => Kind::Paragraph,
                    Tag::Item => Kind::Item,
                    Tag::CodeBlock(_) => Kind::Code,
                    _ => Kind::Other,
                };
                let in_link = self.level().in_link;
                self.open.push(Level {
                    kind,
                    in_link,
                    ..Level::default()
                });
                self.events.push(Event::Start(tag));
            }
            Event::End(tag) => match self.open.pop().and_then(|level| level.close) {
                Some(close) => self.raw(close),
                None => self.events.push(Event::End(tag)),
            },
            // Como en Obsidian, un salto de línea en el texto es un salto de línea al leer.
            Event::SoftBreak | Event::HardBreak => {
                let level = self.level();
                if level.kind == Kind::Title {
                    level.kind = Kind::Paragraph;
                    let close = level.close.take().unwrap_or_default();
                    self.raw(close);
                    self.events.push(Event::Start(Tag::Paragraph));
                } else {
                    self.events.push(Event::HardBreak);
                }
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                let tag = html.trim();
                if ["<br>", "<br/>", "<br />"].contains(&tag) {
                    self.events.push(Event::HardBreak);
                } else if !tag.starts_with("<!--") {
                    self.events.push(Event::Text(html));
                }
            }
            Event::TaskListMarker(done) => {
                let checked = if done { " checked" } else { "" };
                self.raw(format!(r#"<input type="checkbox"{checked}> "#));
            }
            other => self.events.push(other),
        }
    }

    /// Sigue con lo que va detrás de una nota incrustada.
    fn resume(&mut self) {
        let level = self.level();
        if std::mem::take(&mut level.after_embed) && level.kind == Kind::Paragraph {
            self.events.push(Event::Start(Tag::Paragraph));
        }
    }

    /// Añade un texto, con cada `==…==` resaltado. `followed`: detrás hay algo más en la línea.
    fn text(&mut self, text: &str, followed: bool) {
        let text = self.callout(text).unwrap_or(text);
        let in_link = self.level().in_link;
        let mut urls = find_urls(text).peekable();
        let mut copied = 0;
        for at in highlight_marks(text) {
            let end = at + 2;
            let open = self.level().mark;
            while urls.next_if(|url| url.end <= at).is_some() {}
            // Un `==` dentro de una dirección web es parte de ella, salvo que cierre un resaltado.
            if let Some(url) = urls.peek().filter(|url| url.start < at)
                && (open.is_none() || url.end > end)
            {
                continue;
            }
            let before = match text[..at].chars().next_back() {
                Some(c) => !c.is_whitespace(),
                None => !matches!(self.events.last(), None | Some(Event::HardBreak)),
            };
            let after = match text[end..].chars().next() {
                Some(c) => !c.is_whitespace(),
                None => followed,
            };
            self.links_in(&text[copied..at], in_link);
            copied = end;
            if let Some(open) = open.filter(|_| before) {
                self.events[open] = Event::InlineHtml("<mark>".into());
                self.raw("</mark>");
                self.level().mark = None;
            } else {
                if after {
                    self.level().mark = Some(self.events.len());
                }
                self.events.push(Event::Text("==".into()));
            }
        }
        self.links_in(&text[copied..], in_link);
    }

    /// Si con este texto empieza una cita que es un recuadro, la abre y devuelve lo que sigue.
    fn callout<'t>(&mut self, text: &'t str) -> Option<&'t str> {
        let [
            ..,
            Event::Start(Tag::BlockQuote(_)),
            Event::Start(Tag::Paragraph),
        ] = self.events[..]
        else {
            return None;
        };
        let callout = callouts::read(text)?;
        self.events.truncate(self.events.len() - 2);
        let kind = callout.kind;
        let (open, title, close) = match callout.open {
            None => ("<div", "<p class=\"callout-title\">", ["</p>", "</div>"]),
            Some(_) => (
                "<details",
                "<summary class=\"callout-title\">",
                ["</summary>", "</details>"],
            ),
        };
        let expanded = if callout.open == Some(true) {
            " open"
        } else {
            ""
        };
        self.raw(format!(
            "{open} class=\"callout\" data-callout=\"{kind}\"{expanded}>{title}"
        ));
        let [.., quote, paragraph] = &mut self.open[..] else {
            return None;
        };
        quote.close = Some(close[1]);
        paragraph.close = Some(close[0]);
        paragraph.kind = Kind::Title;
        if is_blank(callout.rest) {
            self.events.push(Event::Text(callout.title.into()));
        }
        Some(callout.rest)
    }

    /// Añade un texto con sus etiquetas y direcciones web convertidas en enlaces.
    fn links_in(&mut self, text: &str, in_link: bool) {
        let mut links: Vec<(Range<usize>, String)> = Vec::new();
        if !in_link {
            links.extend(tags::find(text).into_iter().map(|(range, tag)| {
                let open = format!(r##"<a href="#" class="tag" data-tag="{tag}">"##);
                (range, open)
            }));
            links.extend(find_urls(text).map(|range| (range.clone(), url_link(&text[range]).0)));
            links.sort_by_key(|(range, _)| range.start);
        }
        let mut copied = 0;
        for (range, open) in links {
            // Lo que parece una etiqueta dentro de una dirección es parte de ella.
            if range.start < copied {
                continue;
            }
            self.plain(&text[copied..range.start]);
            self.raw(open);
            self.plain(&text[range.clone()]);
            self.raw("</a>");
            copied = range.end;
        }
        self.plain(&text[copied..]);
    }

    fn plain(&mut self, text: &str) {
        if !text.is_empty() {
            self.events.push(Event::Text(text.to_owned().into()));
        }
    }

    fn image(&mut self, link_type: LinkType, dest: &str, alt: &str) {
        let html = match link_type {
            LinkType::WikiLink { has_pothole } => {
                match self.notes.resolve(Written::Wiki(wiki_name(dest))) {
                    Target::File(path) => embed_file(&path, alt),
                    target => {
                        if let Target::Node(id) = target {
                            let title = if has_pothole { alt } else { &place(dest) };
                            if self.embed(id, dest, title) {
                                return;
                            }
                        }
                        let (open, close) = wiki_link(dest, self.notes);
                        format!("{open}{}{close}", escape(alt))
                    }
                }
            }
            _ if is_web_image(dest) => format!(
                r#"<img src="{}" alt="{}" loading="lazy" referrerpolicy="no-referrer">"#,
                escape(dest),
                escape(alt)
            ),
            _ => match self.notes.resolve(Written::File(dest)) {
                Target::File(path) => embed_file(&path, alt),
                _ => escape(alt),
            },
        };
        self.resume();
        self.raw(html);
    }

    /// Muestra una nota dentro de esta. `false` si ahí solo cabe su enlace: en un título, en una
    /// tabla o en medio de un texto con formato.
    fn embed(&mut self, id: i64, dest: &str, title: &str) -> bool {
        let level = self.level();
        let (kind, after_embed) = (level.kind, level.after_embed);
        if !matches!(kind, Kind::Paragraph | Kind::Item) {
            return false;
        }
        let Some(body) = self.notes.embed(id, &section_of(dest)) else {
            return false;
        };
        let level = self.level();
        level.mark = None;
        level.after_embed = true;
        if !after_embed {
            while matches!(self.events.last(), Some(Event::HardBreak))
                || matches!(self.events.last(), Some(Event::Text(text)) if is_blank(text))
            {
                self.events.pop();
            }
            // Un párrafo no puede contener otros: se cierra, o se quita si está vacío.
            if kind == Kind::Paragraph {
                match self.events.last() {
                    Some(Event::Start(Tag::Paragraph)) => drop(self.events.pop()),
                    _ => self.events.push(Event::End(TagEnd::Paragraph)),
                }
            }
        }
        let (open, close) = node_link(id, dest);
        let title = escape(title);
        self.events.push(Event::Html(
            format!("<div class=\"embed\"><p class=\"embed-title\">{open}{title}{close}</p>\n{body}</div>\n").into(),
        ));
        true
    }
}

fn is_blank(text: &str) -> bool {
    text.chars()
        .all(|c| c.is_whitespace() || c == comments::FILLER)
}

/// Dónde hay dos signos `=` seguidos, ni más ni menos.
fn highlight_marks(text: &str) -> impl Iterator<Item = usize> {
    let bytes = text.as_bytes();
    text.match_indices("==")
        .map(|(at, _)| at)
        .filter(move |at| (*at == 0 || bytes[at - 1] != b'=') && bytes.get(at + 2) != Some(&b'='))
}

fn link(link_type: LinkType, dest: &str, notes: &impl Notes) -> (String, &'static str) {
    match link_type {
        LinkType::WikiLink { .. } => wiki_link(dest, notes),
        LinkType::Email => url_link(&format!("mailto:{dest}")),
        _ if is_web(dest) => url_link(dest),
        _ if dest.starts_with('#') => section_link(dest, notes),
        _ => match notes.resolve(Written::File(dest)) {
            Target::Node(id) => node_link(id, dest),
            Target::File(path) => file_link(&path),
            Target::Missing => ("<span>".into(), "</span>"),
        },
    }
}

fn wiki_name(dest: &str) -> &str {
    let path = dest.split('#').next().unwrap_or_default().trim();
    path.trim_end_matches('\\')
}

/// El apartado de un destino: lo que va detrás de la primera `#`.
fn section_of(dest: &str) -> String {
    let section = dest.split_once('#').map_or("", |(_, section)| section);
    let section = percent_decode_str(section).decode_utf8_lossy();
    section.trim().trim_end_matches('\\').to_owned()
}

/// Cómo se nombra una nota incrustada: `Nota › Apartado`.
fn place(dest: &str) -> String {
    let name = wiki_name(dest).rsplit('/').next().unwrap_or_default();
    let section = section_of(dest);
    let parts: Vec<&str> = std::iter::once(name)
        .chain(section.split('#'))
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .collect();
    parts.join(" › ")
}

fn wiki_link(dest: &str, notes: &impl Notes) -> (String, &'static str) {
    let name = wiki_name(dest);
    if name.is_empty() {
        return section_link(dest, notes);
    }
    match notes.resolve(Written::Wiki(name)) {
        Target::Node(id) => node_link(id, dest),
        Target::File(path) => file_link(&path),
        Target::Missing => (
            format!(
                r##"<a href="#" class="node-link missing" data-new="{}">"##,
                escape(name)
            ),
            "</a>",
        ),
    }
}

/// Enlace a un apartado de la propia nota.
fn section_link(dest: &str, notes: &impl Notes) -> (String, &'static str) {
    match notes.resolve(Written::Wiki("")) {
        Target::Node(id) if dest.contains('#') => node_link(id, dest),
        _ => ("<span>".into(), "</span>"),
    }
}

/// `dest` es el destino como está escrito, del que solo importa el apartado.
fn node_link(id: i64, dest: &str) -> (String, &'static str) {
    let section = match section_of(dest).as_str() {
        "" => String::new(),
        section => format!(r#" data-section="{}""#, escape(section)),
    };
    (
        format!(r##"<a href="#" class="node-link" data-node="{id}"{section}>"##),
        "</a>",
    )
}

fn url_link(url: &str) -> (String, &'static str) {
    let url = escape(url);
    (
        format!(r#"<a href="{url}" data-url="{url}" title="{url}">"#),
        "</a>",
    )
}

fn file_link(path: &str) -> (String, &'static str) {
    (
        format!(
            r##"<a href="#" class="file-link" data-file="{}">"##,
            escape(path)
        ),
        "</a>",
    )
}

fn embed_file(path: &str, alt: &str) -> String {
    let alt = escape(alt);
    if files::is_image(path) {
        format!(r#"<img data-file="{}" alt="{alt}">"#, escape(path))
    } else {
        let (open, close) = file_link(path);
        format!("{open}{alt}{close}")
    }
}

fn text_until_image_end<'a>(events: &mut impl Iterator<Item = Event<'a>>) -> String {
    let mut text = String::new();
    let mut depth = 1;
    for event in events {
        match event {
            Event::Start(Tag::Image { .. }) => depth += 1,
            Event::End(TagEnd::Image) => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            Event::Text(t) | Event::Code(t) | Event::InlineMath(t) => text.push_str(&t),
            Event::SoftBreak | Event::HardBreak => text.push(' '),
            _ => {}
        }
    }
    text
}

fn starts_with_any(text: &str, prefixes: &[&str]) -> bool {
    prefixes.iter().any(|prefix| {
        text.get(..prefix.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(prefix))
    })
}

fn is_web(url: &str) -> bool {
    starts_with_any(url, &["http://", "https://", "mailto:"])
}

fn is_web_image(url: &str) -> bool {
    starts_with_any(url, &["https://", "data:image/"])
}

fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            _ => escaped.push(c),
        }
    }
    escaped
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Una bóveda con la nota 1, que es la que se muestra, y la 7, que se llama Idea.
    struct Sample;

    impl Notes for Sample {
        fn resolve(&self, link: Written<'_>) -> Target {
            match link {
                Written::Wiki("") => Target::Node(1),
                Written::Wiki("Idea" | "sub/Idea")
                | Written::File("sub/Idea.md" | "sub/Idea.md#a%20b") => Target::Node(7),
                Written::Wiki("foto.png") => Target::File("adjuntos/foto.png".into()),
                Written::Wiki(_) => Target::Missing,
                Written::File(dest) => {
                    files::resolve("", dest).map_or(Target::Missing, Target::File)
                }
            }
        }

        fn embed(&self, id: i64, section: &str) -> Option<String> {
            (id == 7).then(|| format!("<p>Dentro{section}</p>\n"))
        }
    }

    pub fn html(text: &str) -> String {
        render(text, &Sample)
    }

    #[test]
    fn highlights() {
        for (text, expected) in [
            ("==a==", "<mark>a</mark>"),
            ("a==b==c", "a<mark>b</mark>c"),
            (
                "==a **b** `c`== ==d==",
                "<mark>a <strong>b</strong> <code>c</code></mark> <mark>d</mark>",
            ),
            (
                "**==a==** *==b*==",
                "<strong><mark>a</mark></strong> <em>==b</em>==",
            ),
            ("==**a**==", "<mark><strong>a</strong></mark>"),
            ("==a\nb==", "<mark>a<br />\nb</mark>"),
            ("a == b == c", "a == b == c"),
            ("==a ==b", "==a <mark>b"),
            ("===a=== ==== == ==", "===a=== ==== == =="),
            (r"\==a== `==b==`", "==a== <code>==b==</code>"),
            ("==a", "==a"),
            (
                "==[[Idea|a==b==c]]==",
                "<mark><a href=\"#\" class=\"node-link\" data-node=\"7\">a<mark>b</mark>c</a></mark>",
            ),
        ] {
            let expected = match text {
                // El segundo signo no puede cerrar, así que abre, y se queda sin cerrar.
                "==a ==b" => "==a ==b",
                _ => expected,
            };
            assert_eq!(html(text), format!("<p>{expected}</p>\n"), "{text}");
        }
        assert_eq!(html("==a\n\nb=="), "<p>==a</p>\n<p>b==</p>\n");
        assert!(!html("```\n==a==\n```\n\n$==a==$").contains("<mark>"));
        // En una dirección web es parte de ella, salvo al cerrar.
        let url = |text: &str| {
            let page = html(text);
            let url = page.split("data-url=\"").nth(1).unwrap();
            (
                url.split('"').next().unwrap().to_owned(),
                page.contains("<mark>"),
            )
        };
        assert_eq!(
            url("https://x.com/a==b==c"),
            ("https://x.com/a==b==c".into(), false)
        );
        assert_eq!(
            url("==https://x.com/a==."),
            ("https://x.com/a".into(), true)
        );
        assert_eq!(
            url("==a https://x.com/b==c d=="),
            ("https://x.com/b==c".into(), true)
        );
    }

    #[test]
    fn hides_comments() {
        for (text, expected) in [
            ("a %%b%% c", "<p>a   c</p>\n"),
            ("%%a%% b", "<p> b</p>\n"),
            ("- %%aaaaaaaa%% b", "<ul>\n<li> b</li>\n</ul>\n"),
            (
                "a\n\n%%\n# b\n\n- [ ] c [[d]] #e\n%%\n\nf",
                "<p>a</p>\n<p>f</p>\n",
            ),
            ("%%a%%", ""),
            (
                "> a\n>\n> %%\n> b\n> %%\n>\n> c",
                "<blockquote>\n<p>a</p>\n<p>c</p>\n</blockquote>\n",
            ),
            ("`%%a%%`", "<p><code>%%a%%</code></p>\n"),
            ("%%a", "<p>%%a</p>\n"),
        ] {
            let page = html(text).replace("  ", " ").replace("  ", " ");
            assert_eq!(
                page,
                expected.replace("  ", " ").replace("  ", " "),
                "{text}"
            );
        }
        let page = html(
            "> [!note] a %%oculto%%\n> b %%oculto%%\n\n| c %%oculto%% |\n|---|\n| %%oculto%% |\n\n# d %%oculto%%",
        );
        assert!(!page.contains("oculto") && !page.contains('%'), "{page}");
        assert!(!page.contains(comments::FILLER));
    }

    #[test]
    fn renders_callouts() {
        for (text, expected) in [
            (
                "> [!note]\n> a",
                "<div class=\"callout\" data-callout=\"note\"><p class=\"callout-title\">Nota</p>\
                 <p>a</p>\n</div>",
            ),
            (
                "> [!tip]- Un **gran** ==día==\n> - a\n>\n> b",
                "<details class=\"callout\" data-callout=\"tip\"><summary class=\"callout-title\">\
                 Un <strong>gran</strong> <mark>día</mark></summary><ul>\n<li>a</li>\n</ul>\n<p>b</p>\n</details>",
            ),
            (
                "> [!aviso]+",
                "<details class=\"callout\" data-callout=\"warning\" open>\
                 <summary class=\"callout-title\">Aviso</summary></details>",
            ),
            (
                "> [!bug] a\n> > [!x] b\n> > c",
                "<div class=\"callout\" data-callout=\"bug\"><p class=\"callout-title\">a</p>\
                 <div class=\"callout\" data-callout=\"note\"><p class=\"callout-title\">b</p><p>c</p>\n</div></div>",
            ),
            (
                "> a\n> [!note] b",
                "<blockquote>\n<p>a<br />\n[!note] b</p>\n</blockquote>\n",
            ),
            (
                "> \\[!note] b",
                "<blockquote>\n<p>[!note] b</p>\n</blockquote>\n",
            ),
            ("[!note] b", "<p>[!note] b</p>\n"),
        ] {
            let page = html(text);
            assert_eq!(page.replace('\n', ""), expected.replace('\n', ""), "{text}");
        }
    }

    #[test]
    fn embeds_notes() {
        let embed = |title: &str, section: &str| {
            let place = match section {
                "" => String::new(),
                section => format!(" data-section=\"{section}\""),
            };
            format!(
                "<div class=\"embed\"><p class=\"embed-title\"><a href=\"#\" class=\"node-link\" \
                 data-node=\"7\"{place}>{title}</a></p>\n<p>Dentro{section}</p>\n</div>\n"
            )
        };
        let idea = embed("Idea", "");
        for (text, expected) in [
            ("![[Idea]]", idea.clone()),
            (
                "![[sub/Idea#Uno#Dos]]",
                embed("Idea › Uno › Dos", "Uno#Dos"),
            ),
            ("![[Idea#Uno|otro & más]]", embed("otro &amp; más", "Uno")),
            ("a\n![[Idea]] b", format!("<p>a</p>\n{idea}<p> b</p>\n")),
            (
                "![[Idea]]\n![[Idea]] \nb",
                format!("{idea}{idea}<p>b</p>\n"),
            ),
            (
                "![[Idea]] ![[foto.png]]",
                format!("{idea}<p><img data-file=\"adjuntos/foto.png\" alt=\"foto.png\"></p>\n"),
            ),
            (
                "- a\n  ![[Idea]]\n  b",
                format!("<ul>\n<li>a\n{idea}b</li>\n</ul>\n"),
            ),
            (
                "==a ![[Idea]] b==",
                format!("<p>==a </p>\n{idea}<p> b==</p>\n"),
            ),
            (
                "> [!note]\n> ![[Idea]]",
                format!(
                    "<div class=\"callout\" data-callout=\"note\"><p class=\"callout-title\">Nota</p>{idea}</div>"
                ),
            ),
        ] {
            assert_eq!(
                html(text).replace('\n', ""),
                expected.replace('\n', ""),
                "{text}"
            );
        }
        // Donde no cabe, su enlace. Y si no se puede mostrar, también.
        for text in [
            "# ![[Idea]]",
            "**a ![[Idea]]**",
            "| ![[Idea]] |\n|---|",
            "> [!note] ![[Idea]]",
            "![[#Aquí]]",
            "![[Nada]]",
        ] {
            let page = html(text);
            assert!(!page.contains("embed") && page.contains("<a "), "{page}");
        }
    }

    #[test]
    fn links_plain_urls() {
        let page = html(
            "Ver https://x.com/a_(b)?q=1#c. (http://y.com/#no), xhttp://no.com https:// `https://no.com` [https://z.com](https://w.com)",
        );
        let urls: Vec<&str> = page
            .split("data-url=\"")
            .skip(1)
            .map(|rest| rest.split('"').next().unwrap())
            .collect();
        assert_eq!(
            urls,
            [
                "https://x.com/a_(b)?q=1#c",
                "http://y.com/#no",
                "https://w.com"
            ]
        );
        assert!(!page.contains("data-tag"), "{page}");
        assert!(page.contains("c</a>. ("), "{page}");
    }

    #[test]
    fn renders_node_links() {
        let out = html("[[Idea]] [[a/Nueva#x|por crear]] [texto](sub/Idea.md)");
        for expected in [
            r##"<a href="#" class="node-link" data-node="7">Idea</a>"##,
            r##"<a href="#" class="node-link missing" data-new="a/Nueva">por crear</a>"##,
            r##"<a href="#" class="node-link" data-node="7">texto</a>"##,
        ] {
            assert!(out.contains(expected), "{expected}: {out}");
        }
    }

    #[test]
    fn renders_attachments() {
        let out = html(
            "![Mi foto](adjuntos/mi%20foto.png) ![[foto.png]] [Informe](adjuntos/informe.pdf)",
        );
        assert!(out.contains(r#"<img data-file="adjuntos/mi foto.png" alt="Mi foto">"#));
        assert!(out.contains(r#"<img data-file="adjuntos/foto.png""#));
        assert!(out.contains(r#"data-file="adjuntos/informe.pdf">Informe</a>"#));
    }

    #[test]
    fn renders_latex_for_katex() {
        let out = html("La fórmula $a_1 < b$ y\n\n$$\n\\frac{1}{2}\n$$");
        assert!(out.contains(r#"<span class="math math-inline">a_1 &lt; b</span>"#));
        assert!(out.contains(r#"<span class="math math-display">"#));
        assert!(out.contains(r"\frac{1}{2}"));
    }

    #[test]
    fn neutralizes_dangerous_content() {
        let out = html(
            "<script>alert(1)</script> <img src=x onerror=alert(1)>\n\n\
             [a](javascript:alert(1)) [b](file:///C:/Windows/notepad.exe) [c](../../secreto.txt) \
             [d](C:/Windows/notepad.exe) ![e](javascript:alert(1)) [[\"><script>x]]\n\n\
             <div onclick=\"x()\">hola</div>",
        );
        for bad in [
            "<script",
            "<img",
            "<div",
            "javascript:",
            "data-file",
            "href=\"file",
        ] {
            assert!(!out.contains(bad), "no debería contener {bad}: {out}");
        }
    }
}
