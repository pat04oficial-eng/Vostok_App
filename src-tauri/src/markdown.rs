//! Lectura y conversión del Markdown de los nodos.
//!
//! El mismo analizador decide qué es un enlace al indexar, al renombrar y al mostrar,
//! así que un `[[texto]]` dentro de código o de una fórmula nunca cuenta como enlace.

use std::collections::BTreeSet;

use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd, html};

use crate::files;

const OPTIONS: Options = Options::ENABLE_TABLES
    .union(Options::ENABLE_STRIKETHROUGH)
    .union(Options::ENABLE_TASKLISTS)
    .union(Options::ENABLE_FOOTNOTES)
    .union(Options::ENABLE_MATH)
    .union(Options::ENABLE_WIKILINKS)
    .union(Options::ENABLE_YAML_STYLE_METADATA_BLOCKS);

/// A qué apunta un `[[enlace]]`.
pub enum Target {
    Node,
    /// Archivo de la bóveda, con su ruta relativa a ella.
    File(String),
    Missing,
}

/// Forma con la que se comparan los nombres de nodo: sin distinguir mayúsculas.
pub fn key(name: &str) -> String {
    name.to_lowercase()
}

/// Nombre del nodo en `carpeta/Nodo#Sección`. `None` si solo apunta a una sección.
fn node_name(dest: &str) -> Option<&str> {
    let path = dest.split('#').next().unwrap_or_default();
    let name = path.rsplit('/').next().unwrap_or_default().trim();
    let name = name.strip_suffix(".md").unwrap_or(name);
    (!name.is_empty()).then_some(name)
}

/// Claves de todos los nodos enlazados desde un texto, sin repetir.
pub fn links(text: &str) -> BTreeSet<String> {
    Parser::new_ext(text, OPTIONS)
        .filter_map(|event| match event {
            Event::Start(
                Tag::Link {
                    link_type: LinkType::WikiLink { .. },
                    dest_url,
                    ..
                }
                | Tag::Image {
                    link_type: LinkType::WikiLink { .. },
                    dest_url,
                    ..
                },
            ) => node_name(&dest_url).map(key),
            _ => None,
        })
        .collect()
}

/// Cambia los enlaces a `old_key` por `new_name`, conservando alias y secciones.
/// Devuelve `None` si no hay nada que cambiar.
pub fn rename_links(text: &str, old_key: &str, new_name: &str) -> Option<String> {
    let mut result = String::with_capacity(text.len());
    let mut copied = 0;

    for (event, range) in Parser::new_ext(text, OPTIONS).into_offset_iter() {
        let Event::Start(
            Tag::Link {
                link_type: LinkType::WikiLink { .. },
                dest_url,
                ..
            }
            | Tag::Image {
                link_type: LinkType::WikiLink { .. },
                dest_url,
                ..
            },
        ) = event
        else {
            continue;
        };
        if node_name(&dest_url).map(key).as_deref() != Some(old_key) {
            continue;
        }
        let Some(open) = text[range.clone()].find("[[") else {
            continue;
        };
        let start = range.start + open + 2;
        let end = start + text[start..].find(['|', '#', ']']).unwrap_or(0);
        // Conserva la carpeta si el enlace la incluye.
        let start = text[start..end].rfind('/').map_or(start, |i| start + i + 1);

        result.push_str(&text[copied..start]);
        result.push_str(new_name);
        copied = end;
    }

    (copied > 0).then(|| {
        result.push_str(&text[copied..]);
        result
    })
}

/// Convierte Markdown en HTML seguro: el HTML escrito en la nota se muestra como texto y
/// solo se aceptan enlaces web, de correo o a archivos de la propia bóveda.
///
/// La interfaz completa lo que depende de ella usando estos atributos:
/// `data-node` (abrir nodo), `data-url` (abrir web) y `data-file` (abrir o mostrar archivo).
pub fn render(
    text: &str,
    resolve: impl Fn(&str) -> Target,
    file: impl Fn(&str) -> Option<String>,
) -> String {
    let mut parser = Parser::new_ext(text.trim_start_matches('\u{feff}'), OPTIONS);
    let mut closing = Vec::new();
    let mut events = Vec::new();

    while let Some(event) = parser.next() {
        events.push(match event {
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                ..
            }) => {
                let (open, close) = match link_type {
                    LinkType::WikiLink { .. } => wiki_link(&dest_url, &resolve),
                    LinkType::Email => url_link(&format!("mailto:{dest_url}")),
                    _ if is_web(&dest_url) => url_link(&dest_url),
                    _ => match file(&dest_url) {
                        Some(path) => file_link(&path),
                        None => ("<span>".into(), "</span>"),
                    },
                };
                closing.push(close);
                raw(open)
            }
            Event::End(TagEnd::Link) => raw(closing.pop().unwrap_or_default().into()),
            Event::Start(Tag::Image {
                link_type,
                dest_url,
                ..
            }) => {
                let alt = escape(&plain_text_until_image_end(&mut parser));
                raw(match link_type {
                    LinkType::WikiLink { .. } => match resolve(wiki_name(&dest_url)) {
                        Target::File(path) => embed(&path, &alt),
                        _ => {
                            let (open, close) = wiki_link(&dest_url, &resolve);
                            format!("{open}{alt}{close}")
                        }
                    },
                    _ if is_web_image(&dest_url) => format!(
                        r#"<img src="{}" alt="{alt}" loading="lazy" referrerpolicy="no-referrer">"#,
                        escape(&dest_url)
                    ),
                    _ => match file(&dest_url) {
                        Some(path) => embed(&path, &alt),
                        None => alt,
                    },
                })
            }
            Event::Html(html) | Event::InlineHtml(html) => {
                let tag = html.trim();
                if tag.starts_with("<!--") {
                    Event::Text("".into())
                } else if ["<br>", "<br/>", "<br />"].contains(&tag) {
                    Event::HardBreak
                } else {
                    Event::Text(html)
                }
            }
            // Como en Obsidian, un salto de línea en el texto es un salto de línea al leer.
            Event::SoftBreak => Event::HardBreak,
            other => other,
        });
    }

    let mut output = String::with_capacity(text.len() * 3 / 2);
    html::push_html(&mut output, events.into_iter());
    output
}

fn raw(html: String) -> Event<'static> {
    Event::InlineHtml(html.into())
}

fn wiki_name(dest: &str) -> &str {
    dest.split('#').next().unwrap_or_default().trim()
}

fn wiki_link(dest: &str, resolve: &impl Fn(&str) -> Target) -> (String, &'static str) {
    let Some(name) = node_name(dest) else {
        return ("<span>".into(), "</span>");
    };
    let class = match resolve(wiki_name(dest)) {
        Target::Node => "node-link",
        Target::File(path) => return file_link(&path),
        Target::Missing => "node-link missing",
    };
    (
        format!(
            r##"<a href="#" class="{class}" data-node="{}">"##,
            escape(name)
        ),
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

fn embed(path: &str, alt: &str) -> String {
    if files::is_image(path) {
        format!(r#"<img data-file="{}" alt="{alt}">"#, escape(path))
    } else {
        let (open, close) = file_link(path);
        format!("{open}{alt}{close}")
    }
}

fn plain_text_until_image_end<'a>(events: &mut impl Iterator<Item = Event<'a>>) -> String {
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
mod tests {
    use super::*;

    fn html(text: &str) -> String {
        render(
            text,
            |name| match name {
                "Idea" => Target::Node,
                "foto.png" => Target::File("adjuntos/foto.png".into()),
                _ => Target::Missing,
            },
            |dest| files::resolve("", dest),
        )
    }

    #[test]
    fn finds_wikilinks() {
        let text = "[[Idea]] y [[idea|otra vez]], [[Plan#Fase 1]], ![[Boceto]], [[sub/Nota.md]], [[#local]]";
        let expected = ["boceto", "idea", "nota", "plan"].map(String::from);
        assert_eq!(links(text), BTreeSet::from(expected));
    }

    #[test]
    fn ignores_links_inside_code_and_math() {
        let text = "`[[No]]`\n\n```\n[[Tampoco]]\n```\n\n$[[x]]$\n\n[[Sí]]";
        assert_eq!(links(text), BTreeSet::from(["sí".to_string()]));
    }

    #[test]
    fn renames_links_keeping_alias_section_and_code() {
        let text =
            "Ver [[Idea]], [[idea|alias]], [[sub/Idea#Parte]], ![[Idea]] y `[[Idea]]`. [[Ideas]]";
        assert_eq!(
            rename_links(text, "idea", "Gran idea").unwrap(),
            "Ver [[Gran idea]], [[Gran idea|alias]], [[sub/Gran idea#Parte]], ![[Gran idea]] y `[[Idea]]`. [[Ideas]]"
        );
        assert_eq!(rename_links(text, "nada", "x"), None);
    }

    #[test]
    fn renders_node_links() {
        let out = html("[[Idea]] [[Nueva|por crear]]");
        assert!(out.contains(r##"<a href="#" class="node-link" data-node="Idea">Idea</a>"##));
        assert!(out.contains(
            r##"<a href="#" class="node-link missing" data-node="Nueva">por crear</a>"##
        ));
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
