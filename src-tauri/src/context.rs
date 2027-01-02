//! Lo que rodea a una nota: las que la enlazan, con el texto del enlace, y sus vecinas.

use std::collections::HashSet;

use serde::Serialize;
use tauri::State;

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    files,
    links::{Link, key},
    markdown::{self, Heading},
    nodes::{Graph, Node, Workspace, in_parallel, in_vault},
    search::{Hit, MAX_FRAGMENTS, fragments},
};

const MAX_BACKLINKS: usize = 50;
/// Con más, el mapa pequeño no se entiende.
const MAX_NEIGHBORS: usize = 30;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    backlinks: Vec<Hit>,
    /// Cuántas notas la enlazan, aunque no se devuelvan todas.
    backlink_count: usize,
    /// La nota, las que enlaza o la enlazan, y los enlaces entre todas ellas.
    graph: Graph,
    neighbor_count: usize,
}

#[tauri::command]
pub async fn node_context(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Context, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.context(node_id)).await
}

/// Títulos de un texto, que puede estar sin guardar.
#[tauri::command]
pub async fn outline(
    vault_id: i64,
    content: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Heading>, AppError> {
    in_vault(db, session, vault_id, move |_| {
        Ok(markdown::outline(&content))
    })
    .await
}

/// Títulos de la nota a la que lleva `[[written]]` desde `node_id`. Vacío si no existe.
#[tauri::command]
pub async fn linked_outline(
    vault_id: i64,
    node_id: i64,
    written: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Heading>, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        let folder = files::parent(&vault.node(node_id)?.path).to_owned();
        let Some(id) = Link::wiki(&written)
            .map(|link| vault.find(&link, &folder))
            .transpose()?
            .flatten()
        else {
            return Ok(Vec::new());
        };
        let text = vault.searchable_text(&vault.node(id)?.path);
        Ok(markdown::outline(&text))
    })
    .await
}

/// El título al que lleva `#section` en un texto, y su posición entre todos.
#[tauri::command]
pub async fn find_section(
    vault_id: i64,
    content: String,
    section: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Option<(usize, Heading)>, AppError> {
    in_vault(db, session, vault_id, move |_| {
        Ok(markdown::find_section(&content, &section))
    })
    .await
}

impl Workspace {
    fn context(&self, id: i64) -> Result<Context, AppError> {
        let mut sources = self.backlinks(id)?;
        let backlink_count = sources.len();
        let (graph, neighbor_count) = self.neighbors(id, &sources)?;

        sources.truncate(MAX_BACKLINKS);
        let name = key(files::link_name(&self.node(id)?.path));
        let places = &self.places([name.as_str()])?[&name];
        let fragments = in_parallel(&sources, |source| {
            let text = self.searchable_text(&source.path);
            let folder = files::parent(&source.path);
            let found = markdown::written_links(&text, folder)
                .into_iter()
                .filter(|(_, link)| {
                    let target = (link.name == name).then(|| link.pick(places, &key(folder)));
                    target.flatten().is_some_and(|place| place.id == id)
                })
                .map(|(range, _)| (range, 0))
                .collect();
            fragments(&text, found, MAX_FRAGMENTS)
        });
        let backlinks = sources
            .into_iter()
            .zip(fragments)
            .map(|(Node { id, title, path }, fragments)| Hit {
                id,
                path,
                title: vec![(title, false)],
                fragments,
            })
            .collect();
        Ok(Context {
            backlinks,
            backlink_count,
            graph,
            neighbor_count,
        })
    }

    /// El trozo del mapa que toca una nota, y cuántas vecinas tiene en total.
    fn neighbors(&self, id: i64, sources: &[Node]) -> Result<(Graph, usize), AppError> {
        let targets = self.links_from(&[id])?;
        let mut seen = HashSet::from([id]);
        let mut ids: Vec<i64> = targets
            .into_iter()
            .map(|(_, target)| target)
            .chain(sources.iter().map(|source| source.id))
            .filter(|neighbor| seen.insert(*neighbor))
            .collect();
        let count = ids.len();
        ids.truncate(MAX_NEIGHBORS);
        ids.push(id);
        ids.sort_unstable();

        let nodes = ids
            .iter()
            .map(|id| self.node(*id))
            .collect::<Result<_, _>>()?;
        let links = self
            .links_from(&ids)?
            .into_iter()
            .filter(|(_, target)| ids.binary_search(target).is_ok())
            .collect();
        Ok((Graph { nodes, links }, count))
    }
}

#[cfg(test)]
mod tests {
    use crate::nodes::tests::{put, vault};

    #[test]
    fn shows_who_links_a_note_and_where() {
        let (vault, dir) = vault("contexto");
        put(&dir, "Pan.md", "Con [[Harina]] y [[Nada]].");
        put(&dir, "Harina.md", "De [[Trigo]].");
        put(&dir, "Sub/Trigo.md", "x");
        put(
            &dir,
            "Uno.md",
            "---\na: 1\n---\nAntes\n\nVer 💡 [[pan|el pan]] y [otro](Pan.md), no [[Harina]].\n`[[Pan]]`\n\n![[Pan]]",
        );
        put(&dir, "Lejos.md", "[[Uno]]");
        let nodes = vault.sync().unwrap().nodes;
        let id = |title: &str| nodes.iter().find(|n| n.title == title).unwrap().id;

        let context = vault.context(id("Pan")).unwrap();
        assert_eq!((context.backlink_count, context.neighbor_count), (1, 2));
        let found = serde_json::to_value(&context.backlinks).unwrap();
        assert_eq!(found[0]["path"], "Uno.md");
        let fragments = &found[0]["fragments"];
        assert_eq!(fragments[0]["line"], 6);
        assert_eq!(fragments[0]["from"], 7, "contado como JavaScript");
        assert_eq!(
            fragments[0]["parts"],
            serde_json::json!([
                ["Ver 💡 ", false],
                ["[[pan|el pan]]", true],
                [" y ", false],
                ["[otro](Pan.md)", true],
                [", no [[Harina]].", false]
            ])
        );
        assert_eq!(fragments[1]["line"], 9);
        assert_eq!(fragments.as_array().unwrap().len(), 2);

        // Con los enlaces entre vecinas, pero sin las vecinas de las vecinas.
        let mut expected = vec![
            (id("Pan"), id("Harina")),
            (id("Uno"), id("Pan")),
            (id("Uno"), id("Harina")),
        ];
        expected.sort_unstable();
        assert_eq!(context.graph.links, expected);
        assert_eq!(context.graph.nodes.len(), 3);

        let alone = vault.context(id("Lejos")).unwrap();
        assert!(alone.backlinks.is_empty());
        assert_eq!(alone.graph.nodes.len(), 2);
    }

    #[test]
    fn limits_what_it_returns() {
        let (vault, dir) = vault("contexto-grande");
        put(&dir, "Centro.md", "");
        for i in 0..120 {
            put(&dir, &format!("N{i:03}.md"), "[[Centro]]");
        }
        let nodes = vault.sync().unwrap().nodes;
        let center = nodes.iter().find(|n| n.title == "Centro").unwrap().id;
        let context = vault.context(center).unwrap();
        assert_eq!((context.backlink_count, context.neighbor_count), (120, 120));
        assert_eq!(context.backlinks.len(), 50);
        assert_eq!(context.graph.nodes.len(), 31);
        assert_eq!(context.graph.links.len(), 30);
    }
}
