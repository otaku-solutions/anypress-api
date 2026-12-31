<?php
/**
 * Run by .github/workflows/blueprints.yml after a site type's demo starts and a visitor's answers or website read
 * (/wordpress/anypress-prospect.json, as "Make it yours" on /try writes it) went through the prospect part. Checks the
 * demo against the read, part by part (sample/visitor.php): every part found shows, nothing of the sample business
 * (its name, people, posts, products or booking hosts) is on a public page, and the buttons wear their colour.
 * Throws (the step fails) with every problem found.
 */
require '/wordpress/wp-load.php';
require_once '/wordpress/anypress-sample/visitor.php';
require_once '/wordpress/anypress-sample/colours.php';
$prospect = json_decode((string) file_get_contents('/wordpress/anypress-prospect.json'), true);
$brand = $prospect['brand'];
$name = (string) ($brand['name'] ?: $prospect['company']);
$parts = anypress_visitor_parts($brand);
$found = static fn (string $part): bool => ($parts[$part]['status'] ?? '') === 'found';
$problems = [];
$fail = static function (string $what) use (&$problems): void {
    $problems[] = $what;
};

// Every public page as a visitor sees it (blocks and shortcodes run).
$pages = get_posts(['post_type' => ['page', 'post', 'fluent-products'], 'post_status' => 'publish', 'numberposts' => -1]);
$shown = [];
// (Not $page: WordPress keeps the page number in a global of that name, which rendering blocks sets.)
foreach ($pages as $one) {
    $shown[$one->post_type . ' ' . $one->post_name] = html_entity_decode(wp_strip_all_tags(do_shortcode(do_blocks((string) $one->post_content)) . ' ' . $one->post_title), ENT_QUOTES | ENT_HTML5);
}
$front = (int) get_option('page_on_front');
$home = $shown['page ' . get_post_field('post_name', $front)] ?? '';

// The sample business: its name, the people who write, host or appear for it, its posts and products.
$type = defined('ANYPRESS_TENANT_ROLES') ? (string) ANYPRESS_TENANT_ROLES : 'website';
$sample = (require '/wordpress/anypress-sample/data.php')($type);
$sampleWords = array_filter([
    (string) $sample['business']['name'],
    ...array_map(static fn (array $w): string => $w[0] . ' ' . $w[1], $sample['writers'] ?? []),
    ...array_map(static fn (array $h): string => $sample['people'][$h[0]][0] . ' ' . $sample['people'][$h[0]][1], $sample['bookings']['hosts'] ?? []),
    ...array_map(static fn (array $p): string => (string) $p[0], $sample['posts'] ?? []),
], static fn (string $w): bool => strlen($w) > 4 && stripos($name, $w) === false);
foreach ($shown as $where => $text) {
    foreach ($sampleWords as $word) {
        if (stripos($text, $word) !== false) {
            $fail("$where shows the sample's \"$word\"");
        }
    }
}
foreach (get_posts(['post_type' => ['post', 'fluent-products'], 'post_status' => 'publish', 'numberposts' => -1, 'fields' => 'ids']) as $id) {
    if (!get_post_meta($id, '_anypress_prospect', true)) {
        $fail(get_post_type($id) . ' "' . get_the_title($id) . '" is the sample\'s and is published');
    }
}
// Community and events: none of the sample's spaces, courses, posts, members or events; one space of theirs.
if (class_exists('\\FluentCommunity\\App\\Models\\BaseSpace')) {
    $spaces = \FluentCommunity\App\Models\BaseSpace::withoutGlobalScopes()->whereIn('type', ['community', 'course'])->get();
    foreach ($spaces as $space) {
        if (stripos((string) $space->title, $name) === false) {
            $fail("the community still has the sample's {$space->type} \"{$space->title}\"");
        }
    }
    if (count($spaces) !== 1) {
        $fail('the community has ' . count($spaces) . ' spaces, not one of theirs');
    }
    $feeds = \FluentCommunity\App\Models\Feed::query()->get();
    if (count($feeds) !== 1 || (int) $feeds[0]->user_id !== 1) {
        $fail('the community has ' . count($feeds) . ' posts, not only the owner\'s welcome');
    }
    $others = \FluentCommunity\App\Models\XProfile::where('user_id', '!=', 1)->count();
    if ($others) {
        $fail("$others of the sample's members are still in the community");
    }
}
if (class_exists('\\FluentEvent\\App\\Models\\Event') && ($events = \FluentEvent\App\Models\Event::count())) {
    $fail("$events of the sample's events are still there");
}
if (defined('FLUENT_BOOKING_VERSION')) {
    $mine = (int) get_option('anypress_visitor_calendar');
    $open = \FluentBooking\App\Models\CalendarSlot::where('status', 'active')->where('calendar_id', '!=', $mine)->count();
    if ($open) {
        $fail("$open of the sample hosts' booking times are still open");
    }
    // The home page's booking embed shows their calendar's own times, and only those.
    $mineSlots = $mine ? \FluentBooking\App\Models\CalendarSlot::where('status', 'active')->where('calendar_id', $mine)->pluck('id')->all() : [];
    $embed = preg_match('/\[fluent_booking_team event_ids="([\d,]+)"\]/', (string) get_post_field('post_content', $front), $em) ? array_map('intval', explode(',', $em[1])) : [];
    if (!$mineSlots || !$embed || array_diff($embed, $mineSlots)) {
        $fail('the home page has no booking of theirs');
    }
    if ($mine && stripos((string) \FluentBooking\App\Models\Calendar::find($mine)?->title, $name) === false) {
        $fail('the booking calendar is not under their name');
    }
}

// Each part found shows.
if (get_option('blogname') !== $name) {
    $fail('the site is not named after them: ' . get_option('blogname'));
}
$want = [$name, 'Work with ' . $name];
if ($found('tagline')) {
    $want[] = (string) $brand['tagline'];
}
foreach (array_slice(array_filter($brand['items'] ?? [], 'is_array'), 0, 8) as $item) {
    $want[] = (string) $item['name'];
}
if ($found('about')) {
    $want[] = mb_substr(trim((string) $brand['about']), 0, 40);
}
foreach ($want as $w) {
    if ($w !== '' && !str_contains($home, html_entity_decode($w, ENT_QUOTES | ENT_HTML5))) {
        $fail("the home page lacks \"$w\"");
    }
}
$names = array_map(static fn (array $b): string => (string) ($b['attrs']['metadata']['name'] ?? ''), parse_blocks((string) get_post_field('post_content', $front)));
// The sample's own home sections (pages.php) never stay.
foreach (['Features', 'Questions', 'Latest posts', 'Call to action'] as $section) {
    if (in_array($section, $names, true)) {
        $fail("the home page still has the sample's \"$section\" section");
    }
}
foreach (['Hero' => true, 'Your offer' => !empty($brand['items']), 'Your about' => $found('about'), 'Your contact' => true, 'Your posts' => $found('blog')] as $section => $expected) {
    if (count(array_keys($names, $section, true)) !== ($expected ? 1 : 0)) {
        $fail("the home page has \"$section\" " . count(array_keys($names, $section, true)) . ' times');
    }
}
$about = get_page_by_path('about');
if ($about && ($about->post_status === 'publish') !== $found('about')) {
    $fail('About is ' . $about->post_status . ' though their about was ' . ($found('about') ? 'found' : 'not found'));
}
$contact = get_page_by_path('contact');
foreach (array_filter([(string) ($brand['phone'] ?? ''), (string) ($brand['address'] ?? '')]) as $line) {
    if (!$contact || !str_contains((string) $contact->post_content, esc_html($line))) {
        $fail("Contact does not show \"$line\"");
    }
}
if ($found('blog') && count(get_posts(['post_type' => 'post', 'post_status' => 'publish', 'meta_key' => '_anypress_prospect', 'numberposts' => -1])) === 0) {
    $fail('their posts are not on the blog');
}
if ($found('logo')) {
    $logo = (int) (get_posts(['post_type' => 'attachment', 'post_status' => 'inherit', 'numberposts' => 1, 'fields' => 'ids', 'meta_key' => '_anypress_prospect_logo', 'meta_value' => (string) $brand['logo']])[0] ?? 0);
    if (!$logo || ((int) get_option('site_logo') !== $logo && !str_contains((string) get_post_field('post_content', $front), 'wp-image-' . $logo . '"'))) {
        $fail('their logo is not shown');
    }
}
// No page of the sample business's own stays public (Services, Intake...), however it is worded.
foreach (anypress_visitor_sample_pages() as $id) {
    if ($id !== (int) get_option('page_for_posts')) {
        $fail('the sample\'s page "' . get_the_title($id) . '" is still public');
    }
}

// The menu: only the demo's pages for them (no page of the sample business's own).
$menu = get_posts(['post_type' => 'wp_navigation', 'title' => 'Main menu', 'numberposts' => 1, 'suppress_filters' => true]);
$events = class_exists('\\FluentEvent\\App\\Services\\EventPageService') ? (int) \FluentEvent\App\Services\EventPageService::pageId('events_page_id') : 0;
$keep = array_filter([(int) get_option('page_for_posts'), (int) ($about->ID ?? 0), (int) ($contact->ID ?? 0), (int) (get_page_by_path('shop')->ID ?? 0), $events]);
foreach ($menu ? parse_blocks((string) $menu[0]->post_content) : [] as $link) {
    $id = (int) ($link['attrs']['id'] ?? 0);
    if ($id && (get_post_status($id) !== 'publish' || (!in_array($id, $keep, true) && get_post_type($id) === 'page'))) {
        $fail('the menu links "' . get_the_title($id) . '", which is not one of their pages');
    }
}

// Their colour on the buttons.
$colours = anypress_prospect_colours(is_array($brand['colors'] ?? null) ? $brand['colors'] : []);
// The colours the site shows: the ones saved for it (custom) over the theme's.
$all = wp_get_global_settings(['color', 'palette']);
$palette = array_column($all['custom'] ?? $all['theme'] ?? [], 'color', 'slug');
if ($colours['primary'] && strtolower((string) ($palette['primary'] ?? '')) !== $colours['primary']) {
    $fail('the buttons are ' . ($palette['primary'] ?? 'unset') . ', not their ' . $colours['primary']);
}

if ($problems) {
    throw new RuntimeException("Make it yours ($name on $type):\n- " . implode("\n- ", $problems));
}
echo "Make it yours ($name on $type): every part found shows, nothing of the sample business\n";
