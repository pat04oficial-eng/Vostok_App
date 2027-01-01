//! Qué nodo es el destino de un enlace. Como puede haber varios nodos con el mismo nombre
//! en carpetas distintas, todo el programa lo decide aquí y con las mismas reglas.

use std::cmp::Reverse;

/// Forma con la que se comparan nombres y carpetas: sin distinguir mayúsculas.
pub fn key(name: &str) -> String {
    name.to_lowercase()
}

/// Destino de un enlace tal como está escrito, en minúsculas.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Link {
    /// Nombre del nodo, sin `.md`, o del archivo.
    pub name: String,
    /// Carpeta escrita en el enlace. Vacía si no lleva.
    pub folder: String,
    /// La carpeta es la ruta completa desde la bóveda: `[texto](ruta)` y `[[/Nodo]]`.
    /// Si no, basta con que la del nodo termine así: `[[carpeta/Nodo]]`.
    pub exact: bool,
}

/// Dónde está un nodo que se llama como dice el enlace.
#[derive(Clone, Debug)]
pub struct Place {
    pub id: i64,
    /// Ruta relativa a la bóveda.
    pub path: String,
    /// Carpeta, en minúsculas.
    pub folder: String,
}

impl Link {
    /// Destino de `[[carpeta/Nodo#Sección]]`. `None` si solo apunta a una sección.
    pub fn wiki(written: &str) -> Option<Self> {
        let path = written.split('#').next().unwrap_or_default();
        // En las tablas la barra del alias se escribe `\|`.
        let path = path.trim().trim_end_matches('\\');
        match path.strip_prefix('/') {
            Some(path) => Self::new(path, true),
            None => Self::new(path, false),
        }
    }

    /// Destino de `[texto](ruta)`, con la ruta ya relativa a la bóveda.
    pub fn file(path: &str) -> Option<Self> {
        Self::new(path, true)
    }

    fn new(path: &str, exact: bool) -> Option<Self> {
        let path = key(path);
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", &path));
        let name = name.trim();
        let name = name.strip_suffix(".md").unwrap_or(name);
        (!name.is_empty()).then(|| Self {
            name: name.to_owned(),
            folder: folder.to_owned(),
            exact,
        })
    }

    fn accepts(&self, folder: &str) -> bool {
        folder == self.folder
            || !self.exact
                && (self.folder.is_empty()
                    || folder
                        .strip_suffix(&self.folder)
                        .is_some_and(|rest| rest.ends_with('/')))
    }

    /// Elige el destino entre los nodos con ese nombre: primero el de la ruta escrita, luego
    /// el que está en la misma carpeta que la nota (`from`) y luego el de ruta más corta.
    pub fn pick<'a>(&self, places: &'a [Place], from: &str) -> Option<&'a Place> {
        places
            .iter()
            .filter(|place| self.accepts(&place.folder))
            .min_by(|a, b| {
                let rank = |place: &Place| {
                    (
                        Reverse(!self.folder.is_empty() && place.folder == self.folder),
                        Reverse(place.folder == from),
                        place.path.chars().count(),
                    )
                };
                rank(a).cmp(&rank(b)).then_with(|| a.path.cmp(&b.path))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn places(paths: &[&str]) -> Vec<Place> {
        (0..)
            .zip(paths)
            .map(|(id, path)| Place {
                id,
                path: (*path).into(),
                folder: key(crate::files::parent(path)),
            })
            .collect()
    }

    fn picked<'a>(written: &str, from: &str, places: &'a [Place]) -> Option<&'a str> {
        Link::wiki(written)?
            .pick(places, from)
            .map(|place| place.path.as_str())
    }

    #[test]
    fn prefers_written_path_then_same_folder_then_shortest() {
        let all = places(&["Arte/2024/Plan.md", "Obra/Plan.md", "Casa/Plan.md"]);
        assert_eq!(picked("Plan", "", &all), Some("Casa/Plan.md"));
        assert_eq!(picked("plan", "obra", &all), Some("Obra/Plan.md"));
        assert_eq!(picked("2024/Plan", "obra", &all), Some("Arte/2024/Plan.md"));
        assert_eq!(picked("Obra/Plan#Uno", "casa", &all), Some("Obra/Plan.md"));
        assert_eq!(picked("ra/Plan", "", &all), None, "no vale media carpeta");
        assert_eq!(picked("/Plan", "obra", &all), None, "no hay en la raíz");
        assert_eq!(
            picked("/Plan", "obra", &places(&["Plan.md", "Obra/Plan.md"])),
            Some("Plan.md")
        );
    }

    #[test]
    fn understands_written_links() {
        assert_eq!(Link::wiki("#Sección"), None);
        assert_eq!(Link::wiki(r"Idea\"), Link::wiki("idea.md"));
        let file = Link::file("Arte/Foto.PNG").unwrap();
        assert_eq!(
            (file.folder.as_str(), file.name.as_str(), file.exact),
            ("arte", "foto.png", true)
        );
    }
}
