//! Lienzos: archivos `.canvas` con el formato abierto JSON Canvas (<https://jsoncanvas.org>), el
//! mismo que usa Obsidian. Cada tarjeta es un texto en Markdown, un archivo de la bóveda, una web o
//! un grupo de otras. La interfaz los dibuja y los cambia; aquí se busca en ellos, se reparan sus
//! enlaces y se prepara lo que enseña cada tarjeta.

use std::cell::Cell;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::State;

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    files,
    links::Link,
    markdown::{self, Mentions, Rewrite, Written},
    nodes::{MAX_EMBEDDED_BYTES, Node, Page, Workspace, in_parallel, in_vault},
    render,
};

/// Lo que se enseña de una nota en su tarjeta. El resto se ve al abrirla.
const MAX_NOTE_BYTES: usize = 32 * 1024;

/// Una tarjeta, con lo que hace falta para saber qué enseña.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Card {
    Text {
        text: String,
    },
    File {
        file: String,
        /// `#Apartado`
        #[serde(default)]
        subpath: String,
    },
}

/// Lo que enseña una tarjeta.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Content {
    Text {
        html: String,
    },
    Note {
        id: i64,
        title: String,
        section: String,
        html: String,
    },
    Canvas {
        id: i64,
        title: String,
    },
    Image {
        path: String,
    },
    File {
        path: String,
    },
    /// Ese archivo no está en la bóveda.
    Missing,
}

/// Lo que enseñan varias tarjetas del lienzo `node_id`.
#[tauri::command]
pub async fn render_cards(
    vault_id: i64,
    node_id: i64,
    cards: Vec<Card>,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Content>, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        let canvas = vault.node(node_id)?;
        in_parallel(&cards, |card| vault.card(&canvas, card))
            .into_iter()
            .collect()
    })
    .await
}

/// `None` si no se entiende. Un archivo vacío es un lienzo sin nada.
fn read(content: &str) -> Option<Map<String, Value>> {
    let content = content.trim_start_matches('\u{feff}').trim();
    if content.is_empty() {
        return Some(Map::new());
    }
    serde_json::from_str(content).ok()
}

/// Lo que dice un lienzo.
enum Part<'a> {
    /// El Markdown de una tarjeta.
    Text(&'a str),
    /// La ruta de un archivo de la bóveda.
    File(&'a str),
    /// El nombre de un grupo o de una conexión, o una dirección web.
    Label(&'a str),
}

/// En el orden en que está escrito.
fn parts(canvas: &Map<String, Value>) -> Vec<Part<'_>> {
    let items = |list: &str| {
        canvas
            .get(list)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
    };
    let nodes = items("nodes").flat_map(|node| {
        let field = |name: &str| node.get(name).and_then(Value::as_str);
        match field("type") {
            Some("text") => [field("text").map(Part::Text), None],
            Some("file") => [field("file").map(Part::File), None],
            Some("link") => [field("url").map(Part::Label), None],
            Some("group") => [
                field("label").map(Part::Label),
                field("background").map(Part::File),
            ],
            _ => [None, None],
        }
    });
    let edges = items("edges").map(|edge| edge.get("label")?.as_str().map(Part::Label));
    nodes.chain(edges).flatten().collect()
}

/// Lo que se busca en un lienzo: sus textos y nombres, uno detrás de otro. La interfaz los junta
/// igual (`cardAtLine`) para saber de qué tarjeta es cada línea.
pub fn text(content: &str) -> String {
    let mut text = String::new();
    for part in read(content).iter().flat_map(parts) {
        if let Part::Text(part) | Part::Label(part) = part {
            text += part;
            text.push('\n');
        }
    }
    text
}

/// Lo que menciona un lienzo situado en `folder`.
pub fn mentions(content: &str, folder: &str) -> Mentions {
    let mut all = Mentions::default();
    for part in read(content).iter().flat_map(parts) {
        match part {
            Part::Text(text) => {
                let found = markdown::mentions(text, folder);
                all.links.extend(found.links);
                all.tasks.extend(found.tasks);
                for (key, tag) in found.tags {
                    all.tags.entry(key).or_insert(tag);
                }
            }
            Part::File(file) => {
                let path = files::relative("", file);
                all.links.extend(path.and_then(|path| Link::file(&path)));
            }
            Part::Label(_) => {}
        }
    }
    all
}

/// Cambia la ruta de los archivos para los que `file` devuelve otra, y el destino de los enlaces
/// escritos en las tarjetas para los que `link` devuelve otro. Lo demás queda igual.
pub fn rewrite(
    content: &str,
    file: impl Fn(&str) -> Option<String>,
    link: impl Fn(Written<'_>) -> Option<String>,
) -> Rewrite {
    let Some(mut canvas) = read(content) else {
        return Rewrite {
            text: None,
            complete: false,
        };
    };
    let mut changed = false;
    let mut complete = true;
    let nodes = canvas.get_mut("nodes").and_then(Value::as_array_mut);
    for node in nodes.into_iter().flatten() {
        let name = match node.get("type").and_then(Value::as_str) {
            Some("text") => "text",
            Some("file") => "file",
            Some("group") => "background",
            _ => continue,
        };
        let Some(Value::String(written)) = node.get_mut(name) else {
            continue;
        };
        let new = if name == "text" {
            let rewrite = markdown::rewrite(written, &link);
            complete &= rewrite.complete;
            rewrite.text
        } else {
            file(written)
        };
        if let Some(new) = new {
            *written = new;
            changed = true;
        }
    }
    Rewrite {
        text: changed.then(|| write(&canvas)),
        complete,
    }
}

/// Como lo escribe Obsidian, y también la interfaz (`serialize`): una tarjeta o conexión por línea.
fn write(canvas: &Map<String, Value>) -> String {
    let fields: Vec<String> = canvas
        .iter()
        .map(|(name, value)| {
            let value = match value {
                Value::Array(items)
                    if !items.is_empty() && ["nodes", "edges"].contains(&name.as_str()) =>
                {
                    let items: Vec<String> = items.iter().map(Value::to_string).collect();
                    format!("[\n\t\t{}\n\t]", items.join(",\n\t\t"))
                }
                value => value.to_string(),
            };
            format!("\t{}:{value}", Value::from(name.as_str()))
        })
        .collect();
    format!("{{\n{}\n}}", fields.join(",\n"))
}

/// El principio de un texto, sin cortar ninguna línea.
fn beginning(text: &str) -> &str {
    if text.len() <= MAX_NOTE_BYTES {
        return text;
    }
    let start = &text[..text.floor_char_boundary(MAX_NOTE_BYTES)];
    start.rfind('\n').map_or(start, |end| &start[..end])
}

impl Workspace {
    fn card(&self, canvas: &Node, card: &Card) -> Result<Content, AppError> {
        let (file, subpath) = match card {
            Card::Text { text } => {
                return Ok(Content::Text {
                    html: self.page(canvas, text),
                });
            }
            Card::File { file, subpath } => (file, subpath),
        };
        let Some(path) = files::relative("", file) else {
            return Ok(Content::Missing);
        };
        if files::is_node(&path) {
            let found = Link::file(&path).map(|link| self.find(&link, ""));
            let Some(id) = found.transpose()?.flatten() else {
                return Ok(Content::Missing);
            };
            let node = self.node(id)?;
            return Ok(if files::is_canvas(&node.path) {
                Content::Canvas {
                    id,
                    title: node.title,
                }
            } else {
                let section = subpath.trim_start_matches('#').to_owned();
                Content::Note {
                    id,
                    html: self.note(&node, &section),
                    title: node.title,
                    section,
                }
            });
        }
        Ok(match files::locate(&self.root, &path) {
            None => Content::Missing,
            Some(_) if files::is_image(&path) => Content::Image { path },
            Some(_) => Content::File { path },
        })
    }

    /// El principio de una nota, o de uno de sus apartados.
    fn note(&self, node: &Node, section: &str) -> String {
        let text = self.small_text(&node.path);
        let text = match section {
            "" => text.as_str(),
            section => match markdown::section(&text, section) {
                Some(text) => text,
                None => return hint("Esta nota no tiene ese apartado."),
            },
        };
        let shown = beginning(text);
        let mut html = self.page(node, shown);
        if shown.len() < text.len() {
            html += &hint("Ábrela para ver el resto.");
        }
        html
    }

    fn page(&self, node: &Node, text: &str) -> String {
        let budget = Cell::new(MAX_EMBEDDED_BYTES);
        render::render(text, &Page::new(self, node.id, &node.path, None, &budget))
    }
}

fn hint(text: &str) -> String {
    format!("<p class=\"hint\">{text}</p>\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::tests::{edge, edges, put, text as content, titles, vault};

    /// Lo mismo que escribe Obsidian, con un campo y una tarjeta que Vostok no conoce.
    const MAPA: &str = r##"{
	"nodes":[
		{"id":"g","type":"group","x":-40,"y":-40,"width":900,"height":500,"label":"Viaje a Roma","background":"arte/fondo.png"},
		{"id":"a","type":"text","text":"Ver [[Pan]] y [aquí](arte/Cuadro.md)\n- [ ] comprar #pendientes","x":0,"y":0,"width":250,"height":60,"color":"4"},
		{"id":"b","type":"file","file":"arte/Cuadro.md","subpath":"#Uno","x":300,"y":0,"width":400,"height":400},
		{"id":"c","type":"file","file":"arte/fondo.png","x":300.5,"y":0,"width":400,"height":400},
		{"id":"d","type":"link","url":"https://example.com/receta","x":0,"y":0,"width":400,"height":400},
		{"id":"e","type":"futuro","x":0,"zeta":1,"alfa":[1,2]}
	],
	"edges":[
		{"id":"ab","fromNode":"a","fromSide":"right","toNode":"b","toSide":"left","label":"lleva a"}
	],
	"metadata":{"version":"1.0-1.0","frontmatter":{}}
}"##;

    #[test]
    fn indexes_what_the_cards_say() {
        let text = text(MAPA);
        assert_eq!(
            text,
            "Viaje a Roma\nVer [[Pan]] y [aquí](arte/Cuadro.md)\n- [ ] comprar #pendientes\nhttps://example.com/receta\nlleva a\n"
        );
        let mentions = mentions(MAPA, "");
        assert_eq!(mentions.links.len(), 3);
        assert_eq!(mentions.tags.len(), 1);
        assert_eq!(mentions.tasks.len(), 1);
        for broken in ["{", "[]", "3", r#"{"nodes":3}"#, r#"{"nodes":[3,{}]}"#, ""] {
            assert_eq!(super::text(broken), "", "{broken}");
        }
    }

    #[test]
    fn canvases_are_nodes() {
        let (vault, dir) = vault("lienzo");
        put(&dir, "Mapa.canvas", MAPA);
        put(&dir, "Mapa.md", "Una nota con el mismo nombre");
        put(&dir, "Pan.md", "Está en [[Mapa.canvas]], no en [[Mapa]]");
        put(&dir, "arte/Cuadro.md", "");
        let nodes = vault.sync().unwrap().nodes;
        assert_eq!(titles(&nodes), ["Cuadro", "Mapa", "Mapa", "Pan"]);
        let id = |path: &str| nodes.iter().find(|n| n.path == path).unwrap().id;
        let links = vault.graph().unwrap().links;
        assert!(links.contains(&(id("Mapa.canvas"), id("Pan.md"))));
        assert!(links.contains(&(id("Mapa.canvas"), id("arte/Cuadro.md"))));
        assert!(links.contains(&(id("Pan.md"), id("Mapa.canvas"))));
        assert!(links.contains(&(id("Pan.md"), id("Mapa.md"))));
        let linked = vault.backlinks(id("Mapa.canvas")).unwrap();
        assert_eq!(titles(&linked), ["Pan"]);
    }

    #[test]
    fn moving_notes_repairs_the_canvas_and_nothing_else() {
        let (vault, dir) = vault("lienzo-enlaces");
        put(&dir, "Mapa.canvas", MAPA);
        put(&dir, "Pan.md", "[[Mapa.canvas|mapa]]");
        put(&dir, "arte/Cuadro.md", "");
        put(&dir, "arte/fondo.png", "");
        let nodes = vault.sync().unwrap().nodes;
        let id = |path: &str| nodes.iter().find(|n| n.path == path).unwrap().id;

        vault.rename(id("Pan.md"), "Pan de molde").unwrap();
        let expected = MAPA.replace("[[Pan]]", "[[Pan de molde]]");
        assert_eq!(content(&dir, "Mapa.canvas"), expected);

        vault.rename(id("arte/Cuadro.md"), "Óleo").unwrap();
        let expected = expected
            .replace("(arte/Cuadro.md)", "(arte/Óleo.md)")
            .replace(r#""arte/Cuadro.md""#, r#""arte/Óleo.md""#);
        assert_eq!(content(&dir, "Mapa.canvas"), expected);

        vault.rename_folder("arte", "obras").unwrap();
        assert_eq!(
            content(&dir, "Mapa.canvas"),
            expected.replace("arte/", "obras/")
        );

        vault.rename(id("Mapa.canvas"), "Plano").unwrap();
        assert!(dir.0.join("Plano.canvas").exists());
        assert_eq!(content(&dir, "Pan de molde.md"), "[[Plano.canvas|mapa]]");
        let links = edges(&vault);
        assert!(links.contains(&edge("Pan de molde", "Plano")));
        vault.sync().unwrap();
        assert_eq!(edges(&vault), links, "lo mismo al releer los archivos");
    }

    #[test]
    fn shows_what_is_in_each_card() {
        let (vault, dir) = vault("lienzo-tarjetas");
        put(&dir, "sub/Mapa.canvas", MAPA);
        put(
            &dir,
            "arte/Cuadro.md",
            "# Uno\n[[Otra]] ![[Mapa.canvas]]\n# Dos\nno",
        );
        put(&dir, "arte/Otra.md", "");
        put(&dir, "Larga.md", &"línea de texto\n".repeat(5000));
        put(&dir, "arte/100%25 # [final].png", "");
        put(&dir, "informe.pdf", "");
        let nodes = vault.sync().unwrap().nodes;
        let node = |path: &str| nodes.iter().find(|n| n.path == path).unwrap();
        let canvas = node("sub/Mapa.canvas");
        let file = |file: &str, subpath: &str| {
            let card = Card::File {
                file: file.into(),
                subpath: subpath.into(),
            };
            vault.card(canvas, &card).unwrap()
        };

        let Content::Note { id, html, .. } = file("arte/Cuadro.md", "#uno") else {
            panic!("no es una nota")
        };
        assert_eq!(id, node("arte/Cuadro.md").id);
        let other = format!("data-node=\"{}\"", node("arte/Otra.md").id);
        assert!(html.contains(&other), "{html}");
        assert!(html.contains("Es un lienzo") && !html.contains("Dos"));

        let Content::Note { html, .. } = file("Larga.md", "") else {
            panic!("no es una nota")
        };
        assert!(html.len() < 2 * MAX_NOTE_BYTES && html.contains("el resto"));

        let canvas = Content::Canvas {
            id: canvas.id,
            title: "Mapa".into(),
        };
        assert_eq!(file("sub/Mapa.canvas", ""), canvas);
        let path = "arte/100%25 # [final].png".to_owned();
        assert_eq!(file(&path, ""), Content::Image { path });
        let path = "informe.pdf".to_owned();
        assert_eq!(file(&path, ""), Content::File { path });
        for missing in ["No.md", "no.png", "../informe.pdf", "C:/informe.pdf", ""] {
            assert_eq!(file(missing, ""), Content::Missing, "{missing}");
        }
    }
}
