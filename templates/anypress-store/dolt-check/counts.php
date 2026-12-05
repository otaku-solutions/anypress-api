<?php
// wp eval-file counts.php: every table of the store's database with its row count, as one JSON line. A failed query
// or no tables at all is an error (exit 1), never a count.
global $wpdb;
$tables = $wpdb->get_col("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
if ($wpdb->last_error !== '' || !$tables) {
    fwrite(STDERR, 'counts: no tables (' . $wpdb->last_error . ")\n");
    exit(1);
}
$counts = [];
foreach ($tables as $table) {
    $count = $wpdb->get_var('SELECT COUNT(*) FROM `' . str_replace('`', '``', $table) . '`');
    if ($count === null || $wpdb->last_error !== '') {
        fwrite(STDERR, "counts: $table: " . $wpdb->last_error . "\n");
        exit(1);
    }
    $counts[$table] = (int) $count;
}
ksort($counts);
echo 'COUNTS ' . wp_json_encode($counts) . "\n";
