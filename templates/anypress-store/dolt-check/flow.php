<?php
// wp eval-file flow.php <step>: the edits and checks of the Preview, Publish and Undo test in run.sh. Each step prints
// one JSON line. The preview steps run with WORDPRESS_DB_NAME=wordpress/preview, so they write to the preview branch.
$step = $args[0] ?? '';
$about = fn () => get_page_by_path('dolt-check-about');
$blocks = fn (string $a, string $b): string => "<!-- wp:paragraph --><p>$a</p><!-- /wp:paragraph -->\n\n<!-- wp:paragraph --><p>$b</p><!-- /wp:paragraph -->";
$orders = fn (): int => (int) \FluentCart\App\Models\Order::query()->count();
$state = fn () => ['title' => get_option('blogname'), 'sale' => (bool) get_page_by_path('dolt-check-spring-sale'), 'about' => wp_strip_all_tags($about()?->post_content ?? ''), 'orders' => $orders()];
switch ($step) {
    case 'start': // on live, before the preview is made
        wp_insert_post(['post_type' => 'page', 'post_status' => 'publish', 'post_name' => 'dolt-check-about', 'post_title' => 'About Us', 'post_content' => $blocks('We bake bread every morning.', 'Open 7am to 3pm.')]);
        update_option('blogname', 'Dolt Check Store');
        break;
    case 'preview': // the owner redesigns on the preview: new title, a new page, the first block of About
        update_option('blogname', "Joe's Bakery");
        wp_insert_post(['post_type' => 'page', 'post_status' => 'publish', 'post_name' => 'dolt-check-spring-sale', 'post_title' => 'Spring Sale', 'post_content' => '<!-- wp:paragraph --><p>Half price loaves.</p><!-- /wp:paragraph -->']);
        wp_update_post(['ID' => $about()->ID, 'post_content' => $blocks('We bake sourdough every morning.', 'Open 7am to 3pm.')]);
        break;
    case 'live': // meanwhile on live: the second block of About
        wp_update_post(['ID' => $about()->ID, 'post_content' => $blocks('We bake bread every morning.', 'Open 6am to 3pm.')]);
        break;
}
echo 'STATE ' . wp_json_encode($state()) . "\n";
