<?php
// wp eval-file publish.php <preview branch> <target branch>: merges a preview branch into the target branch with
// WordPress-aware rules, the way Preview and Publish will, and prints what happened as JSON. Rules:
// - rows changed on one side only: Dolt merges them (new orders, users and contacts on live are kept);
// - bookkeeping options (transients, cron, locks): live keeps its own;
// - a page or post changed on both sides: merged block by block, so different blocks edited on each side both land;
//   the same block edited on both sides stops the publish for the owner to choose;
// - anything else that clashes stops the publish.
[$source, $target] = [$args[0] ?? 'preview', $args[1] ?? 'publish'];
$started = microtime(true);
$db = new mysqli(DB_HOST, DB_USER, DB_PASSWORD, 'wordpress/' . $target);
$q = function (string $sql) use ($db): array {
    $r = $db->query($sql);
    if ($r === false) throw new RuntimeException($db->error . ' :: ' . $sql);
    return $r === true ? [] : $r->fetch_all(MYSQLI_ASSOC);
};
$e = fn (string $v): string => "'" . $db->real_escape_string($v) . "'";
$q('SET @@autocommit = 0');
$q('SET @@dolt_allow_commit_conflicts = 1');
$report = ['merge' => $q('CALL dolt_merge(' . $e('--no-commit') . ', ' . $e($source) . ')')[0], 'resolved' => [], 'owner' => []];
foreach ($q('SELECT `table`, num_conflicts FROM dolt_conflicts') as $conflict) {
    $table = $conflict['table'];
    if ($table === $GLOBALS['wpdb']->options) {
        foreach ($q("SELECT * FROM dolt_conflicts_$table") as $row) {
            $name = $row['our_option_name'];
            if (!preg_match('/^_(site_)?transient_|^cron$|_lock$|_last_run$/', $name)) { $report['owner'][] = "option $name"; continue; }
            $q("DELETE FROM dolt_conflicts_$table WHERE our_option_name = " . $e($name));
            $report['resolved'][] = "option $name: bookkeeping, live kept";
        }
    } elseif ($table === $GLOBALS['wpdb']->posts) {
        foreach ($q("SELECT * FROM dolt_conflicts_$table") as $row) {
            $id = (int) $row['our_ID'];
            [$base, $ours, $theirs] = [parse_blocks((string) $row['base_post_content']), parse_blocks((string) $row['our_post_content']), parse_blocks((string) $row['their_post_content'])];
            $merged = count($base) === count($ours) && count($base) === count($theirs) ? [] : null;
            foreach ($merged === null ? [] : $base as $i => $block) {
                [$b, $o, $t] = [serialize_block($block), serialize_block($ours[$i]), serialize_block($theirs[$i])];
                if ($o === $t || $t === $b) $merged[] = $ours[$i];
                elseif ($o === $b) $merged[] = $theirs[$i];
                else { $merged = null; break; }
            }
            if ($merged === null) { $report['owner'][] = "post $id: the same block changed on both"; continue; }
            [$set, $both] = [['post_content' => serialize_blocks($merged)], []];
            foreach ($row as $key => $value) {
                if (!str_starts_with($key, 'base_') || in_array($key, ['base_ID', 'base_post_content'], true)) continue;
                $col = substr($key, 5);
                [$o, $t] = [$row["our_$col"], $row["their_$col"]];
                if ($o === $t || $t === $value) continue;
                if ($o === $value) $set[$col] = $t;
                elseif (in_array($col, ['post_modified', 'post_modified_gmt'], true)) $set[$col] = max($o, $t);
                else $both[] = $col;
            }
            if ($both) { $report['owner'][] = "post $id: " . implode(', ', $both) . ' changed on both'; continue; }
            $q("UPDATE $table SET " . implode(', ', array_map(fn ($c, $v) => "`$c` = " . $e((string) $v), array_keys($set), $set)) . " WHERE ID = $id");
            $q("DELETE FROM dolt_conflicts_$table WHERE our_ID = $id");
            $report['resolved'][] = "post $id: different blocks changed, merged block by block";
        }
    } else {
        $report['owner'][] = "$table: {$conflict['num_conflicts']} rows";
    }
}
// With a live order count, wait (up to 90 s) for a new live order before committing, so run.sh can check that an
// order placed while the publish is open is kept.
if (isset($args[2]) && !$report['owner']) {
    echo "MERGED\n";
    $until = time() + 90;
    while (($count = (int) \FluentCart\App\Models\Order::query()->count()) <= (int) $args[2] && time() < $until) usleep(250000);
    $report['order_during_publish'] = $count > (int) $args[2];
}
if ($report['owner']) {
    $q("CALL dolt_merge('--abort')");
    $report['result'] = 'stopped';
} else {
    $report['result'] = $q('CALL dolt_commit(' . $e('-Am') . ', ' . $e("Publish $source") . ')')[0]['hash'];
}
$report['seconds'] = round(microtime(true) - $started, 2);
echo 'PUBLISH ' . wp_json_encode($report) . "\n";
