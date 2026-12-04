<?php
// wp eval-file store.php: an admin's sign-in cookie and REST nonce, every REST route that takes a GET with no
// parameters, and every published page, post and product, one per line, for the crawl in run.sh.
$admin = get_users(['role' => 'administrator', 'number' => 1])[0];
wp_set_current_user($admin->ID);
$expires = time() + DAY_IN_SECONDS;
$token = WP_Session_Tokens::get_instance($admin->ID)->create($expires);
echo 'COOKIE ' . LOGGED_IN_COOKIE . '=' . rawurlencode(wp_generate_auth_cookie($admin->ID, $expires, 'logged_in', $token))
    . '; ' . AUTH_COOKIE . '=' . rawurlencode(wp_generate_auth_cookie($admin->ID, $expires, 'auth', $token)) . "\n";
// wp_create_nonce() for the session above (it reads the token from the cookie, which wp eval doesn't have).
echo 'NONCE ' . substr(wp_hash(wp_nonce_tick('wp_rest') . '|wp_rest|' . $admin->ID . '|' . $token, 'nonce'), -12, 10) . "\n";
foreach (rest_get_server()->get_routes() as $route => $handlers) {
    if (str_contains($route, '(?P')) continue;
    foreach ($handlers as $handler) {
        if (!empty($handler['methods']['GET'])) { echo "ROUTE /wp-json$route\n"; break; }
    }
}
$types = array_values(array_intersect(['page', 'post', 'fluent-products'], get_post_types()));
foreach (get_posts(['post_type' => $types, 'post_status' => 'publish', 'numberposts' => -1, 'fields' => 'ids']) as $id) {
    echo 'PAGE ' . wp_make_link_relative(get_permalink($id)) . "\n";
}
