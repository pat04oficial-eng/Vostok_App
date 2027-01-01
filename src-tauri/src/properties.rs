//! Las propiedades del principio de una nota: sus nombres y sus valores. Cambiarlas es cosa de
//! la interfaz.

use std::ops::Range;

use crate::links::key;

#[derive(Debug, PartialEq)]
pub struct Property {
    /// Sin comillas.
    pub name: String,
    /// Dónde está escrito el nombre.
    pub name_at: Range<usize>,
    /// Dónde está cada valor, sin comillas ni vacíos: `[a, b]`, uno por línea con guion, o uno
    /// suelto.
    pub values: Vec<Range<usize>>,
}

/// Lee lo que va entre las dos líneas `---`.
pub fn read(text: &str) -> Vec<Property> {
    let mut list: Vec<Property> = Vec::new();
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        let start = at;
        at += line.len();
        let trimmed = line.trim_start();
        let value = if let Some(item) = trimmed.strip_prefix("- ") {
            item
        } else if line.starts_with([' ', '\t', '#']) || ["", "-"].contains(&trimmed.trim_end()) {
            continue;
        } else {
            let (name, value) = split_name(line);
            let name_at = unquote(text, trim(text, start..start + name.len()));
            list.push(Property {
                name: text[name_at.clone()].to_owned(),
                name_at,
                values: Vec::new(),
            });
            value
        };
        let Some(property) = list.last_mut() else {
            continue;
        };
        let value = trim(text, at - value.len()..at);
        match text[value.clone()].strip_prefix('[') {
            Some(items) => {
                let inside = value.start + 1..value.end - usize::from(items.ends_with(']'));
                property.values.extend(split_items(text, inside));
            }
            None => property.values.push(unquote(text, value)),
        }
        property.values.retain(|value| !value.is_empty());
    }
    list
}

/// Valores de las propiedades que se llaman como dice `names`.
pub fn values<'a>(text: &'a str, names: &[&str]) -> Vec<&'a str> {
    read(text)
        .into_iter()
        .filter(|property| names.contains(&key(&property.name).as_str()))
        .flat_map(|property| property.values)
        .map(|value| &text[value])
        .collect()
}

/// Separa `nombre: valor`. El nombre puede llevar dos puntos si no les sigue un espacio.
fn split_name(line: &str) -> (&str, &str) {
    let ends = |at: &usize| {
        line[at + 1..]
            .chars()
            .next()
            .is_none_or(char::is_whitespace)
    };
    let colons = || line.match_indices(':').map(|(at, _)| at);
    match colons().find(ends).or_else(|| colons().next()) {
        Some(at) => (&line[..at], &line[at + 1..]),
        None => (line, ""),
    }
}

/// Separa por comas lo que no está entre comillas.
fn split_items(text: &str, range: Range<usize>) -> Vec<Range<usize>> {
    let mut quote = None;
    let mut items = Vec::new();
    let mut from = range.start;
    for (i, c) in text[range.clone()].char_indices() {
        match (quote, c) {
            (Some(open), _) if open == c => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            (None, ',') => {
                items.push(from..range.start + i);
                from = range.start + i + 1;
            }
            _ => {}
        }
    }
    items.push(from..range.end);
    let clean = |item| unquote(text, trim(text, item));
    items.into_iter().map(clean).collect()
}

fn trim(text: &str, range: Range<usize>) -> Range<usize> {
    let written = &text[range.clone()];
    let start = range.end - written.trim_start().len();
    start..start + written.trim().len()
}

fn unquote(text: &str, range: Range<usize>) -> Range<usize> {
    let quoted = ['"', '\''].into_iter().any(|quote| {
        let inside = text[range.clone()].strip_prefix(quote);
        inside.is_some_and(|inside| inside.ends_with(quote))
    });
    if quoted {
        range.start + 1..range.end - 1
    } else {
        range
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_way_of_writing_a_list() {
        let text = "title: a\naliases: [IA, \"Uno, dos\", 'x y']\nalias: Solo uno\n# no: 1\n\
                    Aliases:\n  - Tres\n  - \"Cuatro\"\n\n-\nsigue: [z]\n";
        assert_eq!(
            values(text, &["alias", "aliases"]),
            ["IA", "Uno, dos", "x y", "Solo uno", "Tres", "Cuatro"]
        );
        for nothing in [
            "aliases:",
            "aliases: []",
            "aliases: \"\"",
            "",
            "aliases",
            "- a",
        ] {
            assert!(values(nothing, &["aliases"]).is_empty(), "{nothing}");
        }
    }

    #[test]
    fn reads_names_and_where_things_are() {
        let text = "Estado: en curso\r\n\"con espacio\": 1\na:b: 2\nweb: https://x.com\nlarga: |\n  \
                    no: cuenta\nvacía:\n";
        let found: Vec<(&str, Vec<&str>)> = read(text)
            .iter()
            .map(|property| {
                let values = property.values.iter().map(|value| &text[value.clone()]);
                (&text[property.name_at.clone()], values.collect())
            })
            .collect();
        assert_eq!(
            found,
            [
                ("Estado", vec!["en curso"]),
                ("con espacio", vec!["1"]),
                ("a:b", vec!["2"]),
                ("web", vec!["https://x.com"]),
                ("larga", vec!["|"]),
                ("vacía", vec![]),
            ]
        );
    }
}
