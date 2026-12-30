<?php
/**
 * A demo made for one business (the API's prospect demos, docs/prospect-demos.md). anypress.io/try?for=<code> writes
 * what was read from the business's website to ANYPRESS_PROSPECT and runs this part last, after the sample business.
 *
 * Who the demo is for decides what it shows ("route"):
 * - owner, chamber, reseller: the site is theirs. It takes their name, tagline, colours and logo, and the home page
 *   opens with them, what they offer (a price only where their own website prints one) and how to reach them.
 * - seller, affiliate: the site stays the sample business, a site they could make or recommend for their customers,
 *   in their kit.
 * - visitor: a visitor on /try ("Make it yours"): what was read from their website, or what they typed (name,
 *   tagline, logo, colour, kit), written by the page in the browser; a logo they chose is a file in the demo. Their
 *   name and tagline go into the sample's opening, followed by what their website offers, and the site keeps
 *   everything of the site type they picked.
 * Every page gets a bar saying who the demo was made for. The rest of the sample stays, so every screen still works.
 */
$prospect = json_decode((string) file_get_contents(ANYPRESS_PROSPECT), true);
if (!is_array($prospect) || empty($prospect['company'])) {
    return;
}
$brand = is_array($prospect['brand'] ?? null) ? $prospect['brand'] : [];
$company = (string) $prospect['company'];
$route = (string) ($prospect['route'] ?? 'owner');
$ownSite = in_array($route, ['owner', 'chamber', 'reseller', 'visitor'], true);

/** A colour's relative luminance (WCAG), from #rrggbb. Null for anything else. */
function anypress_prospect_luminance(string $hex): ?float
{
    if (!preg_match('/^#([0-9a-f]{6})$/i', $hex, $m)) {
        return null;
    }
    $channels = array_map(static function (string $pair): float {
        $c = hexdec($pair) / 255;
        return $c <= 0.03928 ? $c / 12.92 : (($c + 0.055) / 1.055) ** 2.4;
    }, str_split($m[1], 2));
    return 0.2126 * $channels[0] + 0.7152 * $channels[1] + 0.0722 * $channels[2];
}

/** Whether white text can sit on the colour (WCAG AA for normal text). */
function anypress_prospect_takes_white(string $hex): bool
{
    $l = anypress_prospect_luminance($hex);
    return $l !== null && 1.05 / ($l + 0.05) >= 4.5;
}

/** A soft tint of the colour, for backgrounds next to it. */
function anypress_prospect_tint(string $hex, float $white = 0.88): string
{
    $out = '#';
    foreach (str_split(substr($hex, 1), 2) as $pair) {
        $out .= str_pad(dechex((int) round(hexdec($pair) + (255 - hexdec($pair)) * $white)), 2, '0', STR_PAD_LEFT);
    }
    return $out;
}

/** The folder a visitor's own files (their logo) are written to in the demo. */
const ANYPRESS_PROSPECT_UPLOADS = '/wordpress/anypress-prospect/';

/** Copies an image (a web address, or a visitor's file in the demo) into the media library. Answers its id, or 0. */
function anypress_prospect_media(?string $url, string $title): int
{
    static $copied = [];
    if ($url && isset($copied[$url])) {
        return $copied[$url];
    }
    require_once ABSPATH . 'wp-admin/includes/file.php';
    require_once ABSPATH . 'wp-admin/includes/media.php';
    require_once ABSPATH . 'wp-admin/includes/image.php';
    if ($url && str_starts_with($url, ANYPRESS_PROSPECT_UPLOADS) && !str_contains($url, '..') && is_file($url)) {
        $file = wp_tempnam(basename($url));
        copy($url, $file);
    } elseif ($url && preg_match('#^https://#', $url)) {
        $file = download_url($url, 30);
    } else {
        return 0;
    }
    if (is_wp_error($file)) {
        return 0;
    }
    $id = media_handle_sideload(['name' => sanitize_title($title) . '-' . basename((string) wp_parse_url($url, PHP_URL_PATH)), 'tmp_name' => $file], 0, $title);
    if (is_wp_error($id)) {
        @unlink($file);
        return 0;
    }
    update_post_meta($id, '_wp_attachment_image_alt', $title);
    return $copied[$url] = (int) $id;
}

/** Whether a logo is light (white or pale on a see-through background), so it needs a dark place to sit. */
function anypress_prospect_light_logo(int $id): bool
{
    $path = get_attached_file($id);
    if (!$path || !function_exists('imagecreatefromstring') || str_ends_with($path, '.svg')) {
        return false;
    }
    $image = @imagecreatefromstring((string) file_get_contents($path));
    if (!$image) {
        return false;
    }
    [$w, $h] = [imagesx($image), imagesy($image)];
    $sum = 0.0;
    $seen = 0;
    for ($x = 0; $x < 24; $x++) {
        for ($y = 0; $y < 24; $y++) {
            $rgba = imagecolorsforindex($image, imagecolorat($image, (int) ($x * $w / 24), (int) ($y * $h / 24)));
            if ($rgba['alpha'] > 100) {
                continue;
            }
            $sum += (0.2126 * $rgba['red'] + 0.7152 * $rgba['green'] + 0.0722 * $rgba['blue']) / 255;
            $seen++;
        }
    }
    return $seen > 0 && $sum / $seen > 0.75;
}

/** Whether the shop sells their own products (made from the prices their website prints, below). */
function anypress_prospect_has_products(): bool
{
    return (bool) get_posts(['post_type' => 'fluent-products', 'numberposts' => 1, 'fields' => 'ids', 'meta_key' => '_anypress_prospect', 'post_status' => 'publish']);
}

/** A visitor's photos that read well on a page, widest first: none smaller than 600 pixels across, none tall and thin. */
function anypress_prospect_photo_ids(array $urls, string $name): array
{
    $good = [];
    foreach (array_slice(array_values($urls), 0, 8) as $n => $url) {
        $id = anypress_prospect_media(is_string($url) ? $url : null, $name . ' photo ' . ($n + 1));
        $meta = $id ? wp_get_attachment_metadata($id) : [];
        $w = (int) ($meta['width'] ?? 0);
        $h = (int) ($meta['height'] ?? 0);
        if ($w >= 600 && $h > 0 && $w / $h >= 0.75 && $w / $h <= 2.6) {
            $good[$id] = $w / $h;
        }
    }
    arsort($good);
    return array_keys($good);
}

/**
 * A visitor's website was read: their words and pictures take the sample business's place on the home page, About,
 * Contact and the menu. Everything the site type does (shop, bookings, community, blog) stays.
 */
function anypress_prospect_make_theirs(int $front, string $name, array $brand, array $items): void
{
    $photos = anypress_prospect_photo_ids($brand['photos'] ?? [], $name);
    // No photos on their website: the pictures of what they offer, when they are big enough.
    $photos = $photos ?: anypress_prospect_photo_ids(array_column($items, 'image'), $name);
    $heroPhoto = $photos[0] ?? 0;
    $about = trim((string) ($brand['about'] ?? ''));
    $contact = get_page_by_path('contact');
    $contactUrl = $contact ? get_permalink($contact) : home_url('/contact/');
    $reach = array_values(array_filter([
        ['Call', (string) ($brand['phone'] ?? '')],
        ['Visit', (string) ($brand['address'] ?? '')],
        ['Opening hours', implode(', ', array_map('strval', $brand['hours'] ?? []))],
    ], static fn (array $r): bool => $r[1] !== ''));
    $picture = static function (int $id, string $alt): string {
        $url = (string) wp_get_attachment_image_url($id, 'large');
        return $url ? '<!-- wp:image {"id":' . $id . ',"aspectRatio":"4/3","scale":"cover","sizeSlug":"large"} --><figure class="wp-block-image size-large"><img src="' . esc_url($url) . '" alt="' . esc_attr($alt) . '" class="wp-image-' . $id . '" style="aspect-ratio:4/3;object-fit:cover"/></figure><!-- /wp:image -->' : '';
    };
    // Two or three photos side by side; one alone would fill the page, so it waits for a place beside words.
    $gallery = static function (array $ids) use ($picture, $name): string {
        if (count($ids) < 2) {
            return '';
        }
        $columns = '';
        foreach (array_slice($ids, 0, 3) as $id) {
            $columns .= '<!-- wp:column --><div class="wp-block-column">' . $picture($id, $name) . '</div><!-- /wp:column -->';
        }
        return $columns ? anypress_section('Your photos', '<!-- wp:columns {"align":"wide"} --><div class="wp-block-columns alignwide">' . $columns . '</div><!-- /wp:columns -->') : '';
    };

    // What they offer, three to a row, each with its picture and a price only where their own website prints one.
    $offer = '';
    if ($items) {
        $grid = '';
        foreach ($items as $item) {
            $id = anypress_prospect_media($item['image'] ?? null, (string) $item['name']);
            // Small pictures (icons, thumbnails) don't fill the card: the card shows a rule above its name instead.
            $id = $id && (int) (wp_get_attachment_metadata($id)['width'] ?? 0) >= 400 ? $id : 0;
            $grid .= '<!-- wp:group {"style":{"spacing":{"blockGap":"var:preset|spacing|small"}},"layout":{"type":"default"}} --><div class="wp-block-group">'
                . ($id ? $picture($id, (string) $item['name']) : '<!-- wp:separator {"className":"is-style-wide"} --><hr class="wp-block-separator has-alpha-channel-opacity is-style-wide"/><!-- /wp:separator -->')
                . '<!-- wp:heading {"level":3,"fontSize":"medium"} --><h3 class="wp-block-heading has-medium-font-size">' . esc_html((string) $item['name']) . '</h3><!-- /wp:heading -->'
                . (!empty($item['description']) ? '<!-- wp:paragraph {"textColor":"secondary"} --><p class="has-secondary-color has-text-color">' . esc_html((string) $item['description']) . '</p><!-- /wp:paragraph -->' : '')
                . (!empty($item['price']) ? '<!-- wp:paragraph --><p><strong>' . esc_html((string) $item['price']) . '</strong></p><!-- /wp:paragraph -->' : '')
                . '</div><!-- /wp:group -->';
        }
        $offer = anypress_section('Your offer', anypress_titles(__('What we offer')) . '<!-- wp:group {"align":"wide","style":{"spacing":{"blockGap":"var:preset|spacing|x-large"}},"layout":{"type":"grid","columnCount":3,"minimumColumnWidth":"15rem"}} --><div class="wp-block-group alignwide">' . $grid . '</div><!-- /wp:group -->', '', '80rem', 'offer');
    }
    // Their words about them, beside their second photo when there is one.
    $aboutPhoto = $photos[1] ?? 0;
    $aboutText = anypress_titles(sprintf(__('About %s'), $name)) . '<!-- wp:paragraph {"fontSize":"medium"} --><p class="has-medium-font-size">' . esc_html($about) . '</p><!-- /wp:paragraph -->';
    $aboutSection = $about === '' ? '' : ($aboutPhoto
        ? anypress_section('Your about', '<!-- wp:media-text {"align":"wide","mediaId":' . $aboutPhoto . ',"mediaType":"image","verticalAlignment":"center"} --><div class="wp-block-media-text alignwide is-stacked-on-mobile is-vertically-aligned-center"><figure class="wp-block-media-text__media"><img src="' . esc_url((string) wp_get_attachment_image_url($aboutPhoto, 'large')) . '" alt="' . esc_attr($name) . '" class="wp-image-' . $aboutPhoto . ' size-full"/></figure><div class="wp-block-media-text__content">' . $aboutText . '</div></div><!-- /wp:media-text -->', 'tint')
        : anypress_section('Your about', $aboutText, 'tint', '44rem'));
    $more = array_slice($photos, $aboutSection !== '' && $aboutPhoto ? 2 : 1);
    $closing = anypress_section('Your contact', '<!-- wp:group {"style":{"spacing":{"blockGap":"var:preset|spacing|medium"}},"layout":{"type":"default"}} --><div class="wp-block-group">'
        . anypress_titles(sprintf(__('Work with %s'), $name), '', true)
        . ($reach ? '<!-- wp:paragraph {"align":"center","fontSize":"medium"} --><p class="has-text-align-center has-medium-font-size">' . esc_html(implode(' · ', array_column($reach, 1))) . '</p><!-- /wp:paragraph -->' : '')
        . anypress_buttons([[__('Get in touch'), $contactUrl]], true)
        . '</div><!-- /wp:group -->', 'dark', '44rem');

    // The home page: the sample's opening with their photo and buttons, then theirs, then what the site type does.
    $home = '';
    foreach (parse_blocks((string) get_post_field('post_content', $front)) as $block) {
        $label = $block['attrs']['metadata']['name'] ?? '';
        $anchor = $block['attrs']['anchor'] ?? '';
        if ($label === 'Hero') {
            $links = array_values(array_filter([$items ? [__('What we offer'), '#offer'] : null, [__('Get in touch'), $contactUrl]]));
            // Their opening in the theme's brand section: their photo beside their name, tagline and buttons, or, with no
            // photo of theirs, words only (never the sample's photo).
            $words = '<!-- wp:heading {"level":1,"fontSize":"xxx-large"} --><h1 class="wp-block-heading has-xxx-large-font-size">' . esc_html($name) . '</h1><!-- /wp:heading -->'
                . (!empty($brand['tagline']) ? '<!-- wp:paragraph {"fontSize":"medium"} --><p class="has-medium-font-size">' . esc_html((string) $brand['tagline']) . '</p><!-- /wp:paragraph -->' : '')
                . anypress_buttons($links);
            $home .= ($heroPhoto
                ? anypress_section('Hero', '<!-- wp:media-text {"align":"wide","mediaId":' . $heroPhoto . ',"mediaType":"image","verticalAlignment":"center"} --><div class="wp-block-media-text alignwide is-stacked-on-mobile is-vertically-aligned-center"><figure class="wp-block-media-text__media"><img src="' . esc_url((string) wp_get_attachment_image_url($heroPhoto, 'large')) . '" alt="' . esc_attr($name) . '" class="wp-image-' . $heroPhoto . ' size-full"/></figure><div class="wp-block-media-text__content">' . $words . '</div></div><!-- /wp:media-text -->', 'brand', '80rem')
                : anypress_section('Hero', '<!-- wp:group {"style":{"spacing":{"blockGap":"var:preset|spacing|medium"}},"layout":{"type":"default"}} --><div class="wp-block-group">' . $words . '</div><!-- /wp:group -->', 'brand', '60rem'))
                . $offer . $aboutSection;
        } elseif ($label === 'Newsletter') {
            $home .= $gallery($more);
            $more = [];
            $html = (string) preg_replace('#(<h2\b[^>]*>).*?(</h2>)#s', '$1' . esc_html(sprintf(__('Hear from %s'), $name)) . '$2', serialize_block($block), 1);
            $home .= (string) preg_replace('#(<p\b[^>]*>).*?(</p>)#s', '$1' . esc_html__('News and offers now and then. Leave any time.') . '$2', $html, 1);
        } elseif ($anchor === 'book' || ($anchor === 'shop' && anypress_prospect_has_products())) {
            // Their booking calendar, and the shop once it sells what they sell (a price their website prints); the
            // sample's own products stay off their home page.
            $home .= serialize_block($block);
        }
        // The rest (the sample's reasons, questions, latest posts, closing band and the sections added before) goes.
    }
    kses_remove_filters();
    wp_update_post(['ID' => $front, 'post_content' => wp_slash($home . $gallery($more) . $closing)]);

    // About: their own words and photos. Contact: how to reach them, and the contact form.
    $aboutPage = get_page_by_path('about');
    if ($aboutPage) {
        wp_update_post(['ID' => $aboutPage->ID, 'post_content' => wp_slash(
            anypress_story(sprintf(__('About %s'), $name), $about !== '' ? [$about] : [(string) ($brand['tagline'] ?? $name)])
            . $gallery($photos)
            . anypress_call_to_action(__('Say hello'), '', [[__('Contact us'), $contactUrl]])
        )]);
    }
    if ($contact) {
        wp_update_post(['ID' => $contact->ID, 'post_content' => wp_slash(($reach ? anypress_features(__('Get in touch'), $reach, 'tint') : '') . anypress_contact_form())]);
    }
    kses_init();

    // The menu: what the site type does (shop, community, events, blog) and their About and Contact; the sample
    // business's own pages (its services, size guide and the like) go, and its blog is just the blog.
    $blog = (int) get_option('page_for_posts');
    if ($blog) {
        wp_update_post(['ID' => $blog, 'post_title' => __('Blog')]);
    }
    $shop = get_page_by_path('shop');
    $events = class_exists('\\FluentEvent\\App\\Services\\EventPageService') ? (int) \FluentEvent\App\Services\EventPageService::pageId('events_page_id') : 0;
    $keep = array_filter([$shop ? (int) $shop->ID : 0, $events, $blog, $aboutPage ? (int) $aboutPage->ID : 0, $contact ? (int) $contact->ID : 0]);
    $menu = get_posts(['post_type' => 'wp_navigation', 'title' => 'Main menu', 'numberposts' => 1, 'suppress_filters' => true]);
    if ($menu) {
        $links = [];
        foreach (parse_blocks((string) $menu[0]->post_content) as $link) {
            $id = (int) ($link['attrs']['id'] ?? 0);
            if ($id && !in_array($id, $keep, true)) {
                continue;
            }
            if ($id && $id === $blog) {
                $link['attrs']['label'] = __('Blog');
            }
            $links[] = $link;
        }
        wp_update_post(['ID' => $menu[0]->ID, 'post_content' => wp_slash(serialize_blocks($links))]);
    }
}

// The kit the demo was planned in, then the business's own brand colour on top (only where white text stays readable
// on it, as the theme's buttons need).
$user = WP_Theme_JSON_Resolver::get_user_global_styles_post_id();
$styles = json_decode((string) get_post_field('post_content', $user), true) ?: [];
$kitFile = !empty($prospect['kit']) && preg_match('/^[a-z0-9-]+$/', (string) $prospect['kit']) ? get_theme_file_path('styles/kit-' . $prospect['kit'] . '.json') : '';
if ($kitFile && is_file($kitFile)) {
    $kit = json_decode((string) file_get_contents($kitFile), true) ?: [];
    // The kit's palette replaces the one stored before whole: merged, a list and a {theme: [...]} would mix.
    unset($styles['settings']['color']['palette']);
    $styles = array_replace_recursive($styles, array_intersect_key($kit, array_flip(['settings', 'styles'])));
}
$primary = '';
foreach (['primary', 'accent', 'secondary', 'textPrimary'] as $role) {
    $hex = strtolower((string) ($brand['colors'][$role] ?? ''));
    if ($ownSite && anypress_prospect_takes_white($hex)) {
        $primary = $hex;
        break;
    }
}
if ($primary) {
    $stored = $styles['settings']['color']['palette'] ?? null;
    $palette = is_array($stored['theme'] ?? null) ? $stored['theme'] : (is_array($stored) && array_is_list($stored) && $stored ? $stored : wp_get_global_settings(['color', 'palette', 'theme']));
    $palette = array_map(static function (array $c) use ($primary): array {
        if ($c['slug'] === 'primary') {
            $c['color'] = $primary;
        } elseif ($c['slug'] === 'primary-accent') {
            $c['color'] = anypress_prospect_tint($primary);
        }
        return $c;
    }, $palette);
    $styles['settings']['color']['palette'] = $palette;
}
// Their own fonts, where the website's are open-licence and the API copied them: headings in the first, text in the
// second (or the first again).
$faces = [];
foreach ($ownSite ? $brand['fontFaces'] ?? [] : [] as $face) {
    if (is_array($face) && !empty($face['family']) && !empty($face['file']) && in_array((int) ($face['weight'] ?? 0), [400, 700], true)) {
        $faces[(string) $face['family']][] = $face;
    }
}
if ($faces) {
    $families = [];
    foreach ($faces as $family => $list) {
        $generic = in_array($list[0]['category'] ?? '', ['serif', 'monospace'], true) ? $list[0]['category'] : 'sans-serif';
        $families[] = [
            'name' => $family,
            'slug' => 'brand-' . sanitize_title($family),
            'fontFamily' => '"' . str_replace('"', '', $family) . '", ' . $generic,
            'fontFace' => array_map(static fn (array $f): array => ['fontFamily' => $family, 'fontWeight' => (string) (int) $f['weight'], 'fontStyle' => 'normal', 'fontDisplay' => 'swap', 'src' => [esc_url_raw((string) $f['file'])]], $list),
        ];
    }
    $styles['settings']['typography']['fontFamilies']['custom'] = $families;
    $heading = 'var:preset|font-family|' . $families[0]['slug'];
    $body = 'var:preset|font-family|' . ($families[1] ?? $families[0])['slug'];
    $styles['styles']['typography']['fontFamily'] = $body;
    $styles['styles']['elements']['heading']['typography']['fontFamily'] = $heading;
    $styles['styles']['blocks']['core/site-title']['typography']['fontFamily'] = $heading;
    foreach (['button', 'link'] as $element) {
        if (isset($styles['styles']['elements'][$element]['typography']['fontFamily'])) {
            $styles['styles']['elements'][$element]['typography']['fontFamily'] = $body;
        }
    }
}
if ($route === 'visitor' && !empty($brand['logo'])) {
    $logoCss = '.wp-block-site-logo img{width:auto;height:auto;max-height:3rem;max-width:14rem}';
    $styles['styles']['css'] = trim(str_replace($logoCss, '', (string) ($styles['styles']['css'] ?? '')) . "\n" . $logoCss);
}
if ($styles) {
    $styles['version'] = WP_Theme_JSON::LATEST_SCHEMA;
    $styles['isGlobalStylesUserThemeJSON'] = true;
    wp_update_post(['ID' => $user, 'post_content' => wp_slash(wp_json_encode($styles))]);
    wp_clean_theme_json_cache();
}

// A bar on every page: who this demo is for. A must-use plugin, so it shows on every page the visitor opens.
$bar = [
    'owner' => sprintf('A demo of a new website for %s, made by AnyPress. Nothing here is live.', $company),
    'chamber' => sprintf('A demo of a new website for %s, made by AnyPress. Nothing here is live.', $company),
    'reseller' => sprintf('A demo of one %s location on AnyPress. Nothing here is live.', $company),
    'seller' => sprintf('A demo for %s: a client site you could build and sell with AnyPress, under your own name.', $company),
    'affiliate' => sprintf('A demo for %s: the kind of site your customers could get with AnyPress, recommended by you.', $company),
    'visitor' => sprintf('Your demo of a new website for %s on AnyPress. Nothing here is live.', $company),
][$route] ?? sprintf('A demo made for %s by AnyPress.', $company);
$barPlugin = "<?php\nadd_action('wp_body_open', static function () {\n    echo '<p class=\"anypress-prospect-bar\" style=\"margin:0;padding:.6rem 1rem;text-align:center;font-size:.875rem;background:var(--wp--preset--color--main,#15171c);color:var(--wp--preset--color--base,#fff)\">' . "
    . var_export(esc_html($bar), true) . " . '</p>';\n});\n";
file_put_contents(WPMU_PLUGIN_DIR . '/anypress-prospect-bar.php', $barPlugin);

if (!$ownSite) {
    return;
}

$name = (string) ($brand['name'] ?: $company);
if ($route === 'reseller' && !empty($brand['city'])) {
    $name .= ' ' . $brand['city'];
}
update_option('blogname', $name);
update_option('blogdescription', (string) ($brand['tagline'] ?? ''));
if (defined('FLUENTCART_VERSION')) {
    (new \FluentCart\Api\StoreSettings())->set('store_name', $name);
}

// The logo in the header, unless it is pale (made for a dark header): then the header shows the name, and the logo
// sits on the dark opening section of the home page.
$logo = anypress_prospect_media($brand['logo'] ?? null, $name . ' logo');
$lightLogo = $logo && anypress_prospect_light_logo($logo);
if ($logo && !$lightLogo) {
    update_option('site_logo', $logo);
    set_theme_mod('custom_logo', $logo);
}

$e = static fn (string $text): string => esc_html($text);
$paragraph = static fn (string $text): string => "<!-- wp:paragraph -->\n<p>" . esc_html($text) . "</p>\n<!-- /wp:paragraph -->";
$image = static function (int $id, string $alt, string $width = ''): string {
    $url = $id ? wp_get_attachment_image_url($id, 'large') : '';
    if (!$url) {
        return '';
    }
    $attrs = $width ? '{"id":' . $id . ',"width":"' . $width . '","sizeSlug":"large"}' : '{"id":' . $id . ',"sizeSlug":"large"}';
    return '<!-- wp:image ' . $attrs . ' -->' . "\n" . '<figure class="wp-block-image size-large' . ($width ? ' is-resized' : '') . '"><img src="' . esc_url($url) . '" alt="' . esc_attr($alt) . '" class="wp-image-' . $id . '"' . ($width ? ' style="width:' . $width . '"' : '') . '/></figure>' . "\n<!-- /wp:image -->";
};
$section = static fn (string $color, string $text, string $inner, string $name = ''): string => '<!-- wp:group {' . ($name ? '"metadata":{"name":' . wp_json_encode($name) . '},' : '') . '"align":"full","backgroundColor":"' . $color . '","textColor":"' . $text . '","style":{"spacing":{"padding":{"top":"var:preset|spacing|x-large","bottom":"var:preset|spacing|x-large","left":"var:preset|spacing|medium","right":"var:preset|spacing|medium"}}},"layout":{"type":"constrained"}} -->' . "\n"
    . '<div class="wp-block-group alignfull has-' . $text . '-color has-' . $color . '-background-color has-text-color has-background" style="padding-top:var(--wp--preset--spacing--x-large);padding-right:var(--wp--preset--spacing--medium);padding-bottom:var(--wp--preset--spacing--x-large);padding-left:var(--wp--preset--spacing--medium)">' . $inner . "</div>\n<!-- /wp:group -->";

// The opening: their logo, name, tagline and a few words about them.
$opening = ($lightLogo ? $image($logo, $name . ' logo', '240px') : '')
    . "<!-- wp:heading {\"level\":1} -->\n<h1 class=\"wp-block-heading\">" . $e($name) . "</h1>\n<!-- /wp:heading -->"
    . (!empty($brand['tagline']) ? $paragraph((string) $brand['tagline']) : '')
    . (!empty($brand['about']) ? $paragraph((string) $brand['about']) : '');
// A pale logo sits on the brand colour (white text reads on it) or, without one, on the theme's dark colour.
$blocks = [$lightLogo ? $section($primary ? 'primary' : 'main', 'base', $opening, 'Your opening') : $section('primary-accent', 'main', $opening, 'Your opening')];

// What they offer, three to a row, each with its picture and a price only where their own website prints one.
$items = array_values(array_filter($brand['items'] ?? [], static fn ($i) => is_array($i) && !empty($i['name'])));
if ($items) {
    $rows = '';
    foreach (array_chunk($items, 3) as $chunk) {
        $columns = '';
        foreach ($chunk as $item) {
            $picture = anypress_prospect_media($item['image'] ?? null, (string) $item['name']);
            $columns .= "<!-- wp:column -->\n<div class=\"wp-block-column\">" . $image($picture, (string) $item['name'])
                . "<!-- wp:heading {\"level\":3} -->\n<h3 class=\"wp-block-heading\">" . $e((string) $item['name']) . "</h3>\n<!-- /wp:heading -->"
                . (!empty($item['description']) ? $paragraph((string) $item['description']) : '')
                . (!empty($item['price']) ? $paragraph((string) $item['price']) : '')
                . "</div>\n<!-- /wp:column -->";
        }
        $rows .= "<!-- wp:columns -->\n<div class=\"wp-block-columns\">" . $columns . "</div>\n<!-- /wp:columns -->";
    }
    $blocks[] = $section('base', 'main', "<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">" . ($route === 'chamber' ? 'Coming up and member benefits' : 'What we offer') . "</h2>\n<!-- /wp:heading -->" . $rows, 'Your offer');
}

// Their photos, then how to reach them.
$photos = '';
foreach (array_slice($brand['photos'] ?? [], 0, 3) as $n => $url) {
    $photos .= "<!-- wp:column -->\n<div class=\"wp-block-column\">" . $image(anypress_prospect_media((string) $url, $name . ' photo ' . ($n + 1)), $name) . "</div>\n<!-- /wp:column -->";
}
if ($photos) {
    $blocks[] = $section('base', 'main', "<!-- wp:columns -->\n<div class=\"wp-block-columns\">" . $photos . "</div>\n<!-- /wp:columns -->", 'Your photos');
}
$reach = array_filter([(string) ($brand['phone'] ?? ''), (string) ($brand['address'] ?? ''), ...array_map('strval', $brand['hours'] ?? [])]);
if ($reach) {
    $blocks[] = $section('tertiary', 'main', "<!-- wp:heading -->\n<h2 class=\"wp-block-heading\">Visit or call</h2>\n<!-- /wp:heading -->" . implode('', array_map($paragraph, $reach)), 'Your contact');
}

$front = (int) get_option('page_on_front');
// The sections this part adds, by name: answers given again replace them.
$ours = static fn (array $b): bool => in_array($b['attrs']['metadata']['name'] ?? '', ['Your opening', 'Your offer', 'Your about', 'Your photos', 'Your contact'], true);
// A visitor's name and tagline take the place of the sample's in its opening (the Hero), which keeps its design and
// takes their colour. Done again with new answers, it replaces the ones before.
$heroDone = false;
if ($front && $route === 'visitor') {
    $page = array_values(array_filter(parse_blocks((string) get_post_field('post_content', $front)), static fn (array $b): bool => !$ours($b)));
    foreach ($page as $i => $block) {
        if (($block['attrs']['metadata']['name'] ?? '') !== 'Hero') {
            continue;
        }
        $html = serialize_block($block);
        $swap = static fn (string $tag, string $text) => static fn (string $html): string => (string) preg_replace_callback('#(<' . $tag . '\b[^>]*>).*?(</' . $tag . '>)#s', static fn (array $m): string => $m[1] . esc_html($text) . $m[2], $html, 1);
        $html = $swap('h1', $name)($html);
        if (!empty($brand['tagline'])) {
            $html = $swap('p', (string) $brand['tagline'])($html);
        }
        $page[$i] = parse_blocks($html)[0];
        // What their website showed (what they offer, photos, how to reach them) comes right after it.
        array_splice($page, $i + 1, 0, parse_blocks(implode("\n\n", array_slice($blocks, 1))));
        $heroDone = true;
        break;
    }
    if ($heroDone) {
        wp_update_post(['ID' => $front, 'post_content' => wp_slash(serialize_blocks($page))]);
    }
}
// A visitor whose website was read: the sample business's words and pictures make way for theirs. The home page keeps
// the sample's opening design (with their photo and buttons to what they offer and to Contact), then what they offer,
// their own words about them and their photos; the sections that only make sense for the sample business (its
// reasons, questions and latest posts) go, and its sign-up and closing band speak for them. About and Contact become
// theirs, and the menu loses the sample's own pages. The shop, bookings, community and blog stay, so every screen of
// the site type they picked still works.
$read = $route === 'visitor' && $heroDone && ($items || !empty($brand['about']) || !empty($brand['photos']));
if ($front && !$heroDone) {
    // A visitor can change their answers: the opening they had before makes way for the new one.
    $before = array_filter(parse_blocks((string) get_post_field('post_content', $front)), static fn (array $b): bool => !$ours($b));
    wp_update_post(['ID' => $front, 'post_content' => wp_slash(serialize_blocks(array_values($before)))]);
    wp_update_post(['ID' => $front, 'post_content' => wp_slash(implode("\n\n", $blocks) . "\n\n" . get_post_field('post_content', $front))]);
}

// Only what their own website has (a visitor picked their site type, so theirs keeps all of it): when we know what it has, the shop, booking, community and blog of the sample
// leave the home page and the menu if their site has none of it. The sample's own opening goes too: theirs replaces it.
$site = $ownSite && $route !== 'visitor' && is_array($brand['site'] ?? null) ? $brand['site'] : null;
$has = static fn (string $feature): bool => !$site || in_array($feature, (array) ($site['features'] ?? []), true);
if (($site || ($route === 'visitor' && !$heroDone)) && $front) {
    $drop = static function (array $block) use ($has): bool {
        $name = $block['attrs']['metadata']['name'] ?? '';
        $anchor = $block['attrs']['anchor'] ?? '';
        return $name === 'Hero'
            || ($anchor === 'shop' && !$has('shop'))
            || ($anchor === 'book' && !$has('bookings'))
            || ($name === 'Latest posts' && !$has('blog'));
    };
    $kept = array_filter(parse_blocks((string) get_post_field('post_content', $front)), static fn (array $b): bool => !$drop($b));
    wp_update_post(['ID' => $front, 'post_content' => wp_slash(serialize_blocks(array_values($kept)))]);
}
// No shop on their site: the header's product search, account button and cart go too (every page, so a must-use plugin).
if ($site && !$has('shop')) {
    file_put_contents(WPMU_PLUGIN_DIR . '/anypress-prospect-no-shop.php', "<?php\nadd_filter('render_block', static function (\$html, \$block) {\n    return in_array(\$block['blockName'], ['fluent-cart/fluent-products-search-bar', 'fluent-cart/customer-dashboard-button', 'fluent-cart/mini-cart'], true) ? '' : \$html;\n}, 10, 2);\n");
}
$menu = $site ? get_posts(['post_type' => 'wp_navigation', 'title' => 'Main menu', 'numberposts' => 1, 'suppress_filters' => true]) : [];
if ($menu) {
    $shopPage = get_page_by_path('shop');
    $blogPage = (int) get_option('page_for_posts');
    $links = array_filter(parse_blocks((string) $menu[0]->post_content), static function (array $b) use ($has, $shopPage, $blogPage): bool {
        $id = (int) ($b['attrs']['id'] ?? 0);
        return !(($shopPage && $id === (int) $shopPage->ID && !$has('shop'))
            || ($blogPage && $id === $blogPage && !$has('blog'))
            || (($b['attrs']['kind'] ?? '') === 'custom' && function_exists('anypress_portal_url') && ($b['attrs']['url'] ?? '') === anypress_portal_url() && !$has('members')));
    });
    wp_update_post(['ID' => $menu[0]->ID, 'post_content' => wp_slash(serialize_blocks(array_values($links)))]);
}

// Their shop: what they sell, at the prices their website prints, in front of the sample catalogue (which goes to
// draft, so the shop shows only theirs). Items without a printed price stay on the home page only.
if ($ownSite && $has('shop') && defined('FLUENTCART_VERSION') && class_exists('\\FluentCart\\App\\Services\\BulkProductInsertService')) {
    $made = [];
    foreach ($items as $i => $item) {
        $cents = preg_match('/(\d[\d,]*)(?:\.(\d{1,2}))?/', (string) ($item['price'] ?? ''), $m) ? (int) str_replace(',', '', $m[1]) * 100 + (int) str_pad($m[2] ?? '0', 2, '0') : 0;
        if ($cents <= 0) {
            continue;
        }
        $result = (new \FluentCart\App\Services\BulkProductInsertService())->insertChunk([[
            '_cid' => 'prospect' . $i,
            'post_title' => (string) $item['name'],
            'post_excerpt' => (string) ($item['description'] ?? ''),
            'post_content' => (string) ($item['description'] ?? ''),
            'post_status' => 'published',
            'detail' => ['fulfillment_type' => 'physical', 'variation_type' => 'simple'],
            'variants' => [['item_price' => $cents, 'other_info' => ['payment_type' => 'onetime']]],
        ]]);
        $id = (int) ($result['created'][0]['id'] ?? 0);
        $picture = $id ? anypress_prospect_media($item['image'] ?? null, (string) $item['name']) : 0;
        if ($picture) {
            set_post_thumbnail($id, $picture);
        }
        if ($id) {
            update_post_meta($id, '_anypress_prospect', 1);
            $made[] = $id;
        }
    }
    if ($made) {
        foreach (get_posts(['post_type' => 'fluent-products', 'numberposts' => -1, 'fields' => 'ids', 'post_status' => 'publish', 'exclude' => $made]) as $sampleProduct) {
            wp_update_post(['ID' => $sampleProduct, 'post_status' => 'draft']);
        }
        // The sample's categories (clothing and the like) would only confuse the shop's filter.
        foreach (get_terms(['taxonomy' => 'product-categories', 'hide_empty' => false, 'fields' => 'ids']) as $term) {
            wp_delete_term((int) $term, 'product-categories');
        }
    }
}

// Last, once their shop sells what they sell: a visitor whose website was read gets their own home page, About,
// Contact and menu.
if ($read) {
    anypress_prospect_make_theirs($front, $name, $brand, $items);
}
