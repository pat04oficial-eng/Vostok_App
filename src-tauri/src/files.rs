//! Operaciones sobre los archivos de una bóveda. Las rutas internas son siempre relativas
//! a la bóveda y usan `/`, para que sirvan igual en Windows y en Mac.

use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, Ordering},
    time::UNIX_EPOCH,
};

use percent_encoding::percent_decode_str;

use crate::{error::AppError, links::key};

/// Extensión de los lienzos.
pub const CANVAS: &str = "canvas";

/// Carpeta de la bóveda donde se copian las imágenes y documentos insertados.
pub const ATTACHMENTS: &str = "adjuntos";

const IMAGES: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"];

/// Formatos que se abren directamente con su programa. El resto solo se muestra en su
/// carpeta, para que un clic en una nota ajena nunca ejecute un programa.
const DOCUMENTS: &[&str] = &[
    "pdf", "txt", "md", "csv", "rtf", "epub", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt",
    "ods", "odp", "mp3", "wav", "ogg", "flac", "m4a", "mp4", "mov", "mkv", "webm", "avi", "zip",
    "psd", "ai", "blend", "obj", "fbx", "glb", "gltf", "stl",
];

fn has_extension(path: &str, extensions: &[&str]) -> bool {
    Path::new(path)
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extensions.iter().any(|e| e.eq_ignore_ascii_case(extension)))
}

pub fn is_image(path: &str) -> bool {
    has_extension(path, IMAGES)
}

pub fn is_canvas(path: &str) -> bool {
    has_extension(path, &[CANVAS])
}

/// Las notas y los lienzos: lo que Vostok abre, busca y relaciona.
pub fn is_node(path: &str) -> bool {
    has_extension(path, &["md"]) || is_canvas(path)
}

pub fn opens_directly(path: &str) -> bool {
    is_image(path) || has_extension(path, DOCUMENTS)
}

/// Comprueba que un nombre de nodo o carpeta sirva en Windows y Mac y dentro de `[[...]]`.
pub fn validate_title(title: &str) -> Result<&str, AppError> {
    const RESERVED: &[&str] = &["con", "prn", "aux", "nul"];
    let title = title.trim();
    let device = title
        .split('.')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    let is_port = ["com", "lpt"].iter().any(|prefix| {
        device
            .strip_prefix(prefix)
            .is_some_and(|n| n.len() == 1 && n.chars().all(|c| c.is_ascii_digit()))
    });

    if !(1..=120).contains(&title.chars().count()) {
        return Err(AppError::InvalidInput(
            "El nombre debe tener entre 1 y 120 caracteres.",
        ));
    }
    if title
        .chars()
        .any(|c| c.is_control() || r#"<>:"/\|?*[]#^"#.contains(c))
    {
        return Err(AppError::InvalidInput(
            r#"El nombre no puede contener < > : " / \ | ? * [ ] # ^"#,
        ));
    }
    if title.starts_with('.')
        || title.ends_with('.')
        || RESERVED.contains(&device.as_str())
        || is_port
    {
        return Err(AppError::InvalidInput(
            "Ese nombre no está permitido. Prueba con otro.",
        ));
    }
    Ok(title)
}

/// Huella de un archivo para saber si cambió fuera de Vostok.
pub fn version(metadata: &Metadata) -> String {
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |elapsed| elapsed.as_nanos());
    format!("{modified}-{}", metadata.len())
}

/// Huella del archivo, o `None` si no existe.
pub fn current_version(path: &Path) -> io::Result<Option<String>> {
    match fs::metadata(path) {
        Ok(metadata) => Ok(Some(version(&metadata))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

#[derive(Default)]
pub struct Scan {
    /// Todas las notas y los lienzos, con su huella.
    pub nodes: HashMap<String, String>,
    pub folders: Vec<String>,
}

/// Recorre la bóveda. Omite carpetas ocultas (`.git`, `.obsidian`…) y no sigue accesos
/// directos.
pub fn scan(root: &Path) -> io::Result<Scan> {
    let mut found = Scan::default();
    let mut pending = vec![(root.to_path_buf(), String::new())];

    while let Some((dir, prefix)) = pending.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if prefix.is_empty() => return Err(e),
            // Una subcarpeta sin permiso no debe impedir abrir la bóveda.
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if name.starts_with('.') {
                continue;
            }
            let path = format!("{prefix}{name}");
            if metadata.is_dir() {
                pending.push((entry.path(), format!("{path}/")));
                found.folders.push(path);
            } else if metadata.is_file() && is_node(&name) {
                found.nodes.insert(path, version(&metadata));
            }
        }
    }
    Ok(found)
}

/// Escribe en un archivo temporal y lo intercambia, para que un corte de luz o un disco
/// lleno nunca dejen el nodo a medias.
pub fn write_atomic(path: &Path, content: &[u8]) -> io::Result<()> {
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let number = COUNT.fetch_add(1, Ordering::Relaxed);
    let temporary = path.with_file_name(format!(".vostok-{}-{number}.tmp", std::process::id()));
    let result = File::create(&temporary)
        .and_then(|mut file| {
            file.write_all(content)?;
            file.sync_all()
        })
        .and_then(|()| fs::rename(&temporary, path));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// Guarda `source` en la carpeta de adjuntos sin sobrescribir nada y devuelve su ruta.
pub fn attach(root: &Path, name: &str, source: &mut impl io::Read) -> io::Result<String> {
    let folder = root.join(ATTACHMENTS);
    fs::create_dir_all(&folder)?;

    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name, String::new()),
    };
    let mut number = 1;
    let (name, path, mut file) = loop {
        let candidate = match number {
            1 => name.to_owned(),
            n => format!("{stem} {n}{extension}"),
        };
        let path = folder.join(&candidate);
        match File::create_new(&path) {
            Ok(file) => break (candidate, path, file),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => number += 1,
            Err(e) => return Err(e),
        }
    };

    if let Err(e) = io::copy(source, &mut file) {
        drop(file);
        let _ = fs::remove_file(path);
        return Err(e);
    }
    Ok(format!("{ATTACHMENTS}/{name}"))
}

/// Carpeta que contiene un archivo: `sub/nodo.md` → `sub`.
pub fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// Último tramo de una ruta: `sub/nodo.md` → `nodo.md`.
pub fn name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Nombre de un nodo: `sub/nodo.md` → `nodo`.
pub fn title(path: &str) -> &str {
    let name = name(path);
    name.rsplit_once('.').map_or(name, |(title, _)| title)
}

/// Cómo se llama un nodo dentro de `[[...]]`. Los lienzos llevan su extensión, igual que en
/// Obsidian: así no se confunden con una nota del mismo nombre.
pub fn link_name(path: &str) -> &str {
    if is_canvas(path) {
        name(path)
    } else {
        title(path)
    }
}

pub fn join(folder: &str, name: &str) -> String {
    if folder.is_empty() {
        name.to_owned()
    } else {
        format!("{folder}/{name}")
    }
}

/// Lo que queda de `path` dentro de `folder`, sin distinguir mayúsculas. `None` si está fuera.
pub fn inside<'a>(path: &'a str, folder: &str) -> Option<&'a str> {
    let mut rest = path;
    for part in folder.split('/') {
        let (first, others) = rest.split_once('/')?;
        if key(first) != key(part) {
            return None;
        }
        rest = others;
    }
    Some(rest)
}

/// Ruta dentro de la bóveda a la que apunta un enlace relativo escrito en una nota de
/// `folder`. `None` si es absoluto, lleva protocolo o sale de la bóveda.
pub fn resolve(folder: &str, link: &str) -> Option<String> {
    let link = link.split(['#', '?']).next().unwrap_or_default();
    relative(folder, &percent_decode_str(link).decode_utf8().ok()?)
}

/// Como `resolve`, para una ruta escrita tal cual.
pub fn relative(folder: &str, path: &str) -> Option<String> {
    if path.is_empty() || path.starts_with('/') || path.contains([':', '\\', '\0']) {
        return None;
    }
    let mut parts: Vec<&str> = folder.split('/').filter(|part| !part.is_empty()).collect();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            part => parts.push(part),
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Ruta real de un archivo de la bóveda. Falla si no existe o si queda fuera de ella,
/// por ejemplo a través de un acceso directo.
pub fn locate(root: &Path, path: &str) -> Option<PathBuf> {
    let root = dunce::canonicalize(root).ok()?;
    let file = dunce::canonicalize(root.join(path)).ok()?;
    (file.starts_with(&root) && file.is_file()).then_some(file)
}

/// Ruta relativa de una carpeta de la bóveda, escrita como está en el disco. `None` si no
/// existe o si queda fuera.
pub fn folder(root: &Path, path: &str) -> Option<String> {
    let root = dunce::canonicalize(root).ok()?;
    let folder = dunce::canonicalize(root.join(path)).ok()?;
    let relative = folder.strip_prefix(&root).ok()?;
    let parts: Option<Vec<&str>> = relative.iter().map(|part| part.to_str()).collect();
    folder.is_dir().then_some(parts?.join("/"))
}

/// Enlace relativo a `path` para escribirlo en una nota situada en `folder`.
pub fn link_to(folder: &str, path: &str) -> String {
    let from: Vec<&str> = folder.split('/').filter(|part| !part.is_empty()).collect();
    let to: Vec<&str> = path.split('/').collect();
    let shared = from
        .iter()
        .zip(&to[..to.len() - 1])
        .take_while(|(a, b)| a == b)
        .count();

    let mut link = "../".repeat(from.len() - shared);
    for c in to[shared..].join("/").chars() {
        if c.is_ascii_control() || " \"<>`#?%()\\{}|^[]".contains(c) {
            link.push_str(&format!("%{:02X}", c as u32));
        } else {
            link.push(c);
        }
    }
    link
}

/// Markdown que inserta `path` en una nota situada en `folder`.
pub fn markdown_for(folder: &str, path: &str) -> String {
    let name = name(path);
    let (mark, text) = if is_image(path) {
        ("!", name.rsplit_once('.').map_or(name, |(stem, _)| stem))
    } else {
        ("", name)
    };
    let text = text
        .replace('\\', r"\\")
        .replace('[', r"\[")
        .replace(']', r"\]");
    format!("{mark}[{text}]({})", link_to(folder, path))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// Carpeta temporal que se borra al terminar la prueba.
    pub struct TempDir(pub PathBuf);

    impl TempDir {
        pub fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("vostok-{name}-{}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(dunce::canonicalize(dir).unwrap())
        }

        pub fn path(&self) -> &str {
            self.0.to_str().unwrap()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn validates_titles() {
        for good in [
            "Idea",
            " Año 2027 ",
            "v1.2",
            "Común",
            "Console",
            "a_b (c) & d",
        ] {
            assert!(validate_title(good).is_ok(), "{good}");
        }
        for bad in [
            "", "  ", "a/b", r"a\b", "a:b", "¿qué?", "[x]", "a#b", "a|b", "..", ".oculto", "fin.",
            "CON", "nul.txt", "com1", "LPT9", "a\nb",
        ] {
            assert!(validate_title(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn resolves_links_only_inside_the_vault() {
        assert_eq!(
            resolve("", "adjuntos/mi%20foto.png").as_deref(),
            Some("adjuntos/mi foto.png")
        );
        assert_eq!(resolve("a/b", "../c.pdf#pag=2").as_deref(), Some("a/c.pdf"));
        for outside in [
            "../x",
            "/etc/passwd",
            "C:/x",
            "file:///x",
            r"..\x",
            "%2e%2e/x",
            "",
            "#a",
        ] {
            assert_eq!(resolve("", outside), None, "{outside}");
        }
    }

    #[test]
    fn markdown_points_back_to_the_attachment() {
        for (folder, path) in [
            ("", "adjuntos/mi foto (1).png"),
            ("sub/otra", "adjuntos/100% [final] #2.pdf"),
            ("", "adjuntos/año ñ.docx"),
        ] {
            let markdown = markdown_for(folder, path);
            let link = markdown
                .rsplit_once("](")
                .unwrap()
                .1
                .strip_suffix(')')
                .unwrap();
            assert_eq!(resolve(folder, link).as_deref(), Some(path), "{markdown}");
        }
        assert!(markdown_for("", "adjuntos/a.png").starts_with("![a]("));
        assert!(markdown_for("", "adjuntos/a.pdf").starts_with("[a.pdf]("));
    }

    #[test]
    fn relative_links_take_the_shortest_way() {
        for (folder, path, link) in [
            ("", "a/b.md", "a/b.md"),
            ("a", "a/b.md", "b.md"),
            ("a/x", "a/b c.md", "../b%20c.md"),
            ("a/x/y", "b/c.md", "../../../b/c.md"),
            ("a", "a", "../a"),
        ] {
            assert_eq!(link_to(folder, path), link);
            assert_eq!(resolve(folder, link).as_deref(), Some(path));
        }
    }

    #[test]
    fn knows_what_is_inside_a_folder() {
        assert_eq!(inside("Arte/2024/Plan.md", "arte"), Some("2024/Plan.md"));
        assert_eq!(inside("Arte/2024/Plan.md", "Arte/2024"), Some("Plan.md"));
        assert_eq!(inside("Artesanía/Plan.md", "Arte"), None);
        assert_eq!(inside("Arte", "Arte"), None);
    }

    #[test]
    fn attaching_never_overwrites() {
        let dir = TempDir::new("adjuntar");
        let first = attach(&dir.0, "foto.png", &mut &b"uno"[..]).unwrap();
        let second = attach(&dir.0, "foto.png", &mut &b"dos"[..]).unwrap();
        assert_eq!(
            [first.as_str(), second.as_str()],
            ["adjuntos/foto.png", "adjuntos/foto 2.png"]
        );
        assert_eq!(fs::read(dir.0.join(first)).unwrap(), b"uno");
        assert_eq!(fs::read(dir.0.join(second)).unwrap(), b"dos");
    }

    #[test]
    fn only_known_documents_open_directly() {
        assert!(opens_directly("a.PDF") && opens_directly("a.png"));
        for program in ["a.exe", "a.bat", "a.lnk", "a.ps1", "a.html", "a"] {
            assert!(!opens_directly(program), "{program}");
        }
    }
}
