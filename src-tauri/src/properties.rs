//! Las propiedades del principio de una nota que Vostok necesita entender. Las demás solo las
//! interpreta la interfaz.

use crate::links::key;

/// Valores de las propiedades que se llaman como dice `names`, sin comillas: `[a, b]`, uno por
/// línea con guion, o un valor suelto.
pub fn values<'a>(properties: &'a str, names: &[&str]) -> Vec<&'a str> {
    let mut values = Vec::new();
    let mut inside = false;
    for line in properties.lines() {
        let value = if let Some(item) = line.trim_start().strip_prefix("- ") {
            item
        } else if line.starts_with([' ', '\t', '#']) || line.trim().is_empty() {
            continue;
        } else {
            let (name, value) = line.split_once(':').unwrap_or((line, ""));
            inside = names.contains(&key(name.trim()).as_str());
            value
        };
        if !inside {
            continue;
        }
        let value = value.trim();
        match value.strip_prefix('[') {
            Some(list) => values.extend(items(list.strip_suffix(']').unwrap_or(list))),
            None => values.push(unquote(value)),
        }
    }
    values.retain(|value| !value.is_empty());
    values
}

/// Separa por comas lo que no está entre comillas.
fn items(list: &str) -> impl Iterator<Item = &str> {
    let mut quote = None;
    list.split(move |c| {
        match (quote, c) {
            (Some(open), _) if open == c => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            _ => {}
        }
        c == ',' && quote.is_none()
    })
    .map(|item| unquote(item.trim()))
}

fn unquote(value: &str) -> &str {
    ['"', '\'']
        .into_iter()
        .find_map(|quote| value.strip_prefix(quote)?.strip_suffix(quote))
        .unwrap_or(value)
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
        for nothing in ["aliases:", "aliases: []", "aliases: \"\"", "", "aliases"] {
            assert!(values(nothing, &["aliases"]).is_empty(), "{nothing}");
        }
    }
}
