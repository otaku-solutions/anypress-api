<?php
/**
 * Run by .github/workflows/blueprints.yml after a site type's demo starts: a visitor whose website was read ("Make it
 * yours" on /try, the prospect part's visitor route) gets their own home page, About, Contact and menu, and giving
 * the answers again replaces them. Throws (the step fails) on the first thing that isn't so.
 */
require '/wordpress/wp-load.php';
$fail = static function (string $what): never {
    throw new RuntimeException('Make it yours: ' . $what);
};
$front = (int) get_option('page_on_front');
$home = (string) get_post_field('post_content', $front);
$text = wp_strip_all_tags(do_blocks($home));
$name = 'Harbor Lane Bakery Again';
if (get_option('blogname') !== $name) {
    $fail('the site is not named after them: ' . get_option('blogname'));
}
foreach ([$name, 'Sourdough baked every morning', 'Country Loaf', 'A neighbourhood bakery since 2009', 'Work with ' . $name] as $want) {
    if (!str_contains($text, $want)) {
        $fail("the home page lacks \"$want\"");
    }
}
// Only their sections, once each, after the answers were given twice.
$names = array_map(static fn (array $b): string => (string) ($b['attrs']['metadata']['name'] ?? ''), parse_blocks($home));
foreach (['Hero', 'Your offer', 'Your about', 'Your contact'] as $section) {
    if (count(array_keys($names, $section, true)) !== 1) {
        $fail("the home page has \"$section\" " . count(array_keys($names, $section, true)) . ' times');
    }
}
foreach (['Features', 'Questions', 'Latest posts', 'Call to action'] as $sample) {
    if (in_array($sample, $names, true)) {
        $fail("the sample's \"$sample\" section is still on the home page");
    }
}
$sampleName = (string) ((require '/wordpress/anypress-sample/data.php')(defined('ANYPRESS_TENANT_ROLES') ? (string) ANYPRESS_TENANT_ROLES : 'website')['business']['name']);
if ($sampleName !== '' && str_contains($text, $sampleName)) {
    $fail("the home page still names the sample business ($sampleName)");
}
$about = get_page_by_path('about');
if (!$about || !str_contains((string) $about->post_content, 'A neighbourhood bakery since 2009')) {
    $fail('About is not theirs');
}
$contact = get_page_by_path('contact');
if (!$contact || !str_contains((string) $contact->post_content, '12 Harbor Lane')) {
    $fail('Contact does not say where they are');
}
// The menu: no page of the sample business's own (its services page and the like).
$menu = get_posts(['post_type' => 'wp_navigation', 'title' => 'Main menu', 'numberposts' => 1, 'suppress_filters' => true]);
$services = (int) get_option('anypress_sample_services_page');
foreach ($menu ? parse_blocks((string) $menu[0]->post_content) : [] as $link) {
    if ($services && (int) ($link['attrs']['id'] ?? 0) === $services) {
        $fail('the menu still links the sample business\'s own page');
    }
}
echo "Make it yours: home, About, Contact and menu are the visitor's\n";
