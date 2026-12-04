<?php
// wp eval-file defaults.php: gives every NOT NULL column without a default the value MariaDB fills in when an insert
// leaves it out. WordPress turns strict SQL mode off and plugins rely on that (FluentCart's guest checkout inserts a
// customer without its `notes`); Dolt doesn't support non-strict mode yet (dolthub/dolt#2172), so without this the
// checkout fails. Prints how many columns it changed.
global $wpdb;
$columns = $wpdb->get_results($wpdb->prepare(
    "SELECT table_name AS t, column_name AS c, column_type AS type, data_type AS data, collation_name AS coll FROM information_schema.columns
     WHERE table_schema = %s AND is_nullable = 'NO' AND column_default IS NULL AND extra NOT LIKE %s",
    DB_NAME, '%auto_increment%'
));
$changed = 0;
foreach ($columns as $col) {
    $data = strtolower($col->data);
    if (str_contains($data, 'text')) $default = "('')";
    elseif (in_array($data, ['varchar', 'char'], true)) $default = "''";
    elseif (in_array($data, ['int', 'bigint', 'tinyint', 'smallint', 'mediumint', 'decimal', 'float', 'double'], true)) $default = '0';
    elseif ($data === 'enum' && preg_match("/^enum\\('((?:[^'\\\\]|\\\\.)*)'/", $col->type, $m)) $default = "'" . $m[1] . "'";
    else continue; // dates and JSON: MariaDB's zero value has no Dolt equivalent, and none of the template's inserts leave them out
    $collate = $col->coll ? ' COLLATE ' . $col->coll : '';
    if ($wpdb->query("ALTER TABLE `{$col->t}` MODIFY `{$col->c}` {$col->type}{$collate} NOT NULL DEFAULT {$default}") !== false) $changed++;
}
echo "DEFAULTS $changed of " . count($columns) . "\n";
