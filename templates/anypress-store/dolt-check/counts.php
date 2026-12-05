<?php
// wp eval-file counts.php: every table of the store's database with its row count, as one JSON line.
global $wpdb;
$counts = [];
foreach ($wpdb->get_col("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'") as $table) {
    $counts[$table] = (int) $wpdb->get_var("SELECT COUNT(*) FROM `$table`");
}
ksort($counts);
echo 'COUNTS ' . wp_json_encode($counts) . "\n";
