<?php
/**
 * Make It Yours (anypress.io/try): the visitor's demo, one part at a time. Each part of the website is built only from
 * what was read from their website (the API's parts record, src/visitorparts.ts) or what they typed. A part that
 * wasn't found is left out, or shows a neutral stand-in named for them where the site type needs it (booking, shop).
 * Nothing of the sample business (its name, people, words, photos, products or posts) shows on a public page; its
 * orders, bookings and contacts stay in wp-admin as sample data. prospect.php runs this for the visitor route.
 *
 * The parts, in order: shop, booking, blog, home page (opening, offer, about, booking, shop, blog, photos, sign-up,
 * contact), About, Contact, menu.
 */

/** Each part: found or missing. The API's record when the website was read whole, else worked out from the brand. */
function anypress_visitor_parts(array $brand): array
{
    $given = is_array($brand['parts'] ?? null) ? $brand['parts'] : [];
    $x = is_array($brand['extras'] ?? null) ? $brand['extras'] : [];
    $found = static fn (bool $yes): array => ['status' => $yes ? 'found' : 'missing'];
    $worked = [
        'name' => $found(!empty($brand['name'])),
        'tagline' => $found(!empty($brand['tagline'])),
        'logo' => $found(!empty($brand['logo'])),
        'hero' => $found(!empty($brand['photos'])),
        'offer' => $found(!empty($brand['items'])),
        'about' => $found(trim((string) ($brand['about'] ?? '')) !== ''),
        'photos' => $found(count($brand['photos'] ?? []) >= 2),
        'contact' => $found(!empty($brand['phone']) || !empty($brand['address']) || !empty($brand['hours']) || !empty($x['emails']) || !empty($x['phones'])),
        'menu' => $found(!empty($x['menu'])),
        'booking' => $found(!empty($x['bookingPage']) || in_array('bookings', (array) ($brand['site']['features'] ?? []), true)),
        'shop' => $found((bool) array_filter($brand['items'] ?? [], static fn ($i): bool => is_array($i) && !empty($i['price']))),
        'blog' => $found(!empty($x['posts'])),
    ];
    foreach ($given as $part => $status) {
        if (is_array($status) && in_array($status['status'] ?? '', ['found', 'missing'], true)) {
            $worked[$part] = ['status' => $status['status']];
        }
    }
    return $worked;
}

/** A price as cents, from the words their website prints ("$12.50", "12"). 0 when there is none. */
function anypress_visitor_cents(string $price): int
{
    return anypress_prospect_cents($price);
}

/**
 * Shop: their products at the prices their website prints. The sample's products go to draft and its categories go,
 * so the shop shows only theirs; with none, one neutral draft ("Your first product") waits in wp-admin. Answers the
 * products made.
 */
function anypress_visitor_shop(string $name, array $items): array
{
    if (!defined('FLUENTCART_VERSION') || !class_exists('\\FluentCart\\App\\Services\\BulkProductInsertService')) {
        return [];
    }
    // Answers given again: the products made before go.
    foreach (get_posts(['post_type' => 'fluent-products', 'numberposts' => -1, 'fields' => 'ids', 'post_status' => 'any', 'meta_key' => '_anypress_prospect']) as $old) {
        wp_delete_post((int) $old, true);
    }
    $insert = static function (string $title, string $about, int $cents, string $status, int $i): int {
        $result = (new \FluentCart\App\Services\BulkProductInsertService())->insertChunk([[
            '_cid' => 'visitor' . $i,
            'post_title' => $title,
            'post_excerpt' => $about,
            'post_content' => $about,
            'post_status' => $status,
            'detail' => ['fulfillment_type' => 'physical', 'variation_type' => 'simple'],
            'variants' => [['item_price' => $cents, 'other_info' => ['payment_type' => 'onetime']]],
        ]]);
        $id = (int) ($result['created'][0]['id'] ?? 0);
        if ($id) {
            update_post_meta($id, '_anypress_prospect', 1);
        }
        return $id;
    };
    $made = [];
    foreach ($items as $i => $item) {
        $cents = anypress_visitor_cents((string) ($item['price'] ?? ''));
        if ($cents <= 0) {
            continue;
        }
        $id = $insert((string) $item['name'], (string) ($item['description'] ?? ''), $cents, 'published', $i);
        $picture = $id ? anypress_prospect_media($item['image'] ?? null, (string) $item['name']) : 0;
        if ($picture) {
            set_post_thumbnail($id, $picture);
        }
        if ($id) {
            $made[] = $id;
        }
    }
    if (!$made) {
        $insert(__('Your first product'), sprintf(__('A product %s sells. Add its name, photo and price.'), $name), 1000, 'draft', 0);
    }
    foreach (get_posts(['post_type' => 'fluent-products', 'numberposts' => -1, 'fields' => 'ids', 'post_status' => 'publish', 'exclude' => $made]) as $sampleProduct) {
        wp_update_post(['ID' => $sampleProduct, 'post_status' => 'draft']);
    }
    foreach (get_terms(['taxonomy' => 'product-categories', 'hide_empty' => false, 'fields' => 'ids']) as $term) {
        wp_delete_term((int) $term, 'product-categories');
    }
    return $made;
}

/**
 * Booking: a calendar under their name, with their offers as the times to book when their website takes bookings,
 * or one "Book a visit with {name}" time. The sample's hosts stop taking bookings (their past sessions stay in
 * wp-admin). Answers the section for the home page, or '' without FluentBooking.
 */
function anypress_visitor_booking(string $name, array $items, bool $found): string
{
    if (!defined('FLUENT_BOOKING_VERSION') || !class_exists('\\FluentBooking\\App\\Services\\CalendarService')) {
        return '';
    }
    $mine = (int) get_option('anypress_visitor_calendar');
    foreach (\FluentBooking\App\Models\Calendar::where('id', '!=', $mine)->get() as $calendar) {
        \FluentBooking\App\Models\CalendarSlot::where('calendar_id', $calendar->id)->update(['status' => 'draft']);
    }
    $calendar = $mine ? \FluentBooking\App\Models\Calendar::find($mine) : null;
    if (!$calendar) {
        $made = \FluentBooking\App\Services\CalendarService::createCalendar(['title' => $name, 'user_id' => 1, 'description' => '']);
        $calendar = is_array($made) ? ($made['calendar'] ?? null) : null;
        if (!$calendar) {
            return '';
        }
        update_option('anypress_visitor_calendar', (int) $calendar->id);
    }
    $calendar->title = $name;
    $calendar->save();
    $times = $found && $items ? array_slice(array_map(static fn (array $i): array => [(string) $i['name'], (string) ($i['description'] ?? '')], $items), 0, 3) : [[sprintf(__('Book a visit with %s'), $name), '']];
    $slots = $calendar->events()->orderBy('id')->get()->all();
    $first = $slots[0] ?? null;
    if (!$first) {
        return '';
    }
    $ids = [];
    foreach ($times as $n => [$title, $about]) {
        $fields = ['title' => $title, 'description' => $about, 'duration' => 30, 'status' => 'active'];
        $slot = $slots[$n] ?? null;
        if (!$slot) {
            \FluentBooking\App\Services\CalendarService::createCalendarEvents($calendar, [$fields + ['event_type' => 'single', 'availability_type' => 'existing_schedule', 'availability_id' => $first->availability_id, 'location_type' => 'in_person_organizer', 'location_settings' => [['type' => 'in_person_organizer', 'title' => '', 'display_on_booking' => '']]]]);
            $slot = $calendar->events()->where('title', $title)->orderBy('id', 'desc')->first();
        } else {
            foreach ($fields as $key => $value) {
                $slot->{$key} = $value;
            }
            $slot->save();
        }
        if ($slot) {
            $ids[] = (int) $slot->id;
        }
    }
    // Times from answers given before, now fewer.
    foreach (array_slice($slots, count($times)) as $extra) {
        $extra->status = 'draft';
        $extra->save();
    }
    return $ids ? anypress_embed(__('Book a time'), '[fluent_booking_team event_ids="' . implode(',', $ids) . '"]', 'book') : '';
}

/**
 * Blog: their latest posts, each a short post that links to the whole post on their website. The sample's posts go to
 * draft. Answers the section for the home page ('' when their website has no posts).
 */
function anypress_visitor_blog(array $posts): string
{
    foreach (get_posts(['post_type' => 'post', 'numberposts' => -1, 'fields' => 'ids', 'post_status' => ['publish', 'future']]) as $id) {
        if (!get_post_meta($id, '_anypress_prospect', true)) {
            wp_update_post(['ID' => $id, 'post_status' => 'draft']);
        }
    }
    foreach (get_posts(['post_type' => 'post', 'numberposts' => -1, 'fields' => 'ids', 'post_status' => 'any', 'meta_key' => '_anypress_prospect']) as $old) {
        wp_delete_post((int) $old, true);
    }
    $list = '';
    foreach (array_slice($posts, 0, 3) as $n => $post) {
        $url = esc_url_raw((string) ($post['url'] ?? ''));
        $title = trim((string) ($post['title'] ?? ''));
        if ($title === '' || !str_starts_with($url, 'https://')) {
            continue;
        }
        $host = (string) wp_parse_url($url, PHP_URL_HOST);
        $id = wp_insert_post([
            'post_type' => 'post',
            'post_status' => 'publish',
            'post_title' => $title,
            'post_date' => gmdate('Y-m-d H:i:s', time() - $n * DAY_IN_SECONDS),
            'post_content' => '<!-- wp:paragraph --><p><a href="' . esc_url($url) . '">' . esc_html(sprintf(__('Read the whole post on %s'), $host)) . '</a></p><!-- /wp:paragraph -->',
        ]);
        if ($id && !is_wp_error($id)) {
            update_post_meta($id, '_anypress_prospect', 1);
            $list .= '<!-- wp:list-item --><li><a href="' . esc_url((string) get_permalink($id)) . '">' . esc_html($title) . '</a></li><!-- /wp:list-item -->';
        }
    }
    return $list ? anypress_section('Your posts', anypress_titles(__('From the blog')) . '<!-- wp:list {"fontSize":"medium"} --><ul class="wp-block-list has-medium-font-size">' . $list . '</ul><!-- /wp:list -->', '', '44rem', 'posts') : '';
}

/**
 * An item's own picture for its card: at least 280 pixels wide (a card is about that wide on a phone), and not a blank
 * placeholder, which shops print as a small flat image (under 0.02 bytes a pixel; a real photo is several times that).
 */
function anypress_visitor_item_picture(array $item): int
{
    $id = anypress_prospect_media($item['image'] ?? null, (string) ($item['name'] ?? ''));
    $meta = $id ? wp_get_attachment_metadata($id) : [];
    $w = (int) ($meta['width'] ?? 0);
    $h = (int) ($meta['height'] ?? 0);
    $file = $id ? (string) get_attached_file($id) : '';
    $bytes = $file && is_file($file) ? (int) filesize($file) : 0;
    return $w >= 280 && $h > 0 && $bytes / ($w * $h) >= 0.02 ? $id : 0;
}

/**
 * Community and events, on site types that have them. Their website has neither part to read, so the sample's spaces,
 * courses, posts, members' profiles and events come out (through FluentCommunity's and FluentEvent's own routes and
 * models), and one empty space named for them is left, with a welcome post from the site's owner, for them to fill.
 * The Events page stays, with FluentEvent's own empty calendar. Returns the space's address, or '' without a community.
 */
function anypress_visitor_community(string $name): string
{
    $api = 'anypress_sample_api';
    if (class_exists('\\FluentEvent\\App\\Models\\Event')) {
        foreach (\FluentEvent\App\Models\Event::query()->pluck('id')->all() as $id) {
            $api('DELETE', '/fluent-event/v2/events/' . (int) $id);
        }
        foreach (\FluentEvent\App\Models\Calendar::query()->pluck('id')->all() as $id) {
            $api('DELETE', '/fluent-event/v2/calendars/' . (int) $id);
        }
    }
    if (!class_exists('\\FluentCommunity\\App\\Models\\BaseSpace')) {
        return '';
    }
    $owner = get_current_user_id() ?: 1;
    wp_set_current_user($owner);
    foreach (\FluentCommunity\App\Models\BaseSpace::withoutGlobalScopes()->get() as $space) {
        if ($space->type === 'course') {
            $api('DELETE', '/fluent-community/v2/admin/courses/' . (int) $space->id);
        } elseif ($space->type === 'community') {
            $api('DELETE', '/fluent-community/v2/spaces/' . $space->slug);
        }
    }
    foreach (\FluentCommunity\App\Models\BaseSpace::withoutGlobalScopes()->where('type', 'space_group')->pluck('id')->all() as $id) {
        $api('DELETE', '/fluent-community/v2/spaces/space_groups/' . (int) $id);
    }
    // Posts left outside a space (members' own timelines) and the sample members' profiles.
    foreach (\FluentCommunity\App\Models\Feed::query()->pluck('id')->all() as $id) {
        $api('DELETE', '/fluent-community/v2/feeds/' . (int) $id);
    }
    \FluentCommunity\App\Models\XProfile::where('user_id', '!=', $owner)->get()->each(static fn ($profile) => $profile->delete());

    [, $group] = $api('POST', '/fluent-community/v2/spaces/space_groups', ['title' => $name, 'slug' => sanitize_title($name), 'description' => '']);
    $slug = sanitize_title($name . ' members');
    $api('POST', '/fluent-community/v2/spaces', ['space' => [
        'title' => sprintf(__('%s members'), $name), 'slug' => $slug, 'privacy' => 'public',
        'description' => sprintf(__('The place for %s\'s customers to talk, ask and share.'), $name),
        'parent_id' => (int) ($group['data']['id'] ?? $group['group']['id'] ?? $group['id'] ?? 0) ?: null,
    ]]);
    $api('POST', '/fluent-community/v2/feeds', [
        'title' => sprintf(__('Welcome to %s'), $name), 'space' => $slug,
        'message' => __('Say hello below and tell everyone what brought you here.'),
    ]);
    return home_url('/portal/space/' . $slug . '/home');
}

/** The visitor's demo: every part, in order, from what their website gave. */
function anypress_visitor_build(int $front, string $name, array $brand, array $items, int $paleLogo = 0): void
{
    $parts = anypress_visitor_parts($brand);
    $has = static fn (string $part): bool => ($parts[$part]['status'] ?? '') === 'found';
    $x = is_array($brand['extras'] ?? null) ? $brand['extras'] : [];

    $made = anypress_visitor_shop($name, $items);
    $booking = anypress_visitor_booking($name, $items, $has('booking'));
    anypress_visitor_community($name);
    $posts = anypress_visitor_blog($has('blog') ? (array) ($x['posts'] ?? []) : []);

    $photos = anypress_prospect_photo_ids($brand['photos'] ?? [], $name);
    $photos = $photos ?: anypress_prospect_photo_ids(array_column($items, 'image'), $name);
    $heroPhoto = $photos[0] ?? 0;
    $about = trim((string) ($brand['about'] ?? ''));
    $contact = get_page_by_path('contact');
    $contactUrl = $contact ? (string) get_permalink($contact) : home_url('/contact/');
    $email = (string) ($x['emails'][0] ?? '');
    $reach = array_values(array_filter([
        ['Call', (string) ($brand['phone'] ?? '')],
        ['Email', $email],
        ['Visit', (string) ($brand['address'] ?? '')],
        ['Opening hours', implode(', ', array_map('strval', $brand['hours'] ?? []))],
    ], static fn (array $r): bool => $r[1] !== ''));
    $picture = static function (int $id, string $alt): string {
        $url = (string) wp_get_attachment_image_url($id, 'large');
        return $url ? '<!-- wp:image {"id":' . $id . ',"aspectRatio":"4/3","scale":"cover","sizeSlug":"large"} --><figure class="wp-block-image size-large"><img src="' . esc_url($url) . '" alt="' . esc_attr($alt) . '" class="wp-image-' . $id . '" style="aspect-ratio:4/3;object-fit:cover"/></figure><!-- /wp:image -->' : '';
    };
    $gallery = static function (array $ids) use ($picture, $name): string {
        if (count($ids) < 2) {
            return '';
        }
        $columns = '';
        foreach (array_slice($ids, 0, 3) as $id) {
            $columns .= '<!-- wp:column --><div class="wp-block-column">' . $picture($id, $name) . '</div><!-- /wp:column -->';
        }
        return anypress_section('Your photos', '<!-- wp:columns {"align":"wide"} --><div class="wp-block-columns alignwide">' . $columns . '</div><!-- /wp:columns -->');
    };
    $media = static fn (int $id, string $words, string $style, string $label): string => anypress_section($label, '<!-- wp:media-text {"align":"wide","mediaId":' . $id . ',"mediaType":"image","verticalAlignment":"center"} --><div class="wp-block-media-text alignwide is-stacked-on-mobile is-vertically-aligned-center"><figure class="wp-block-media-text__media"><img src="' . esc_url((string) wp_get_attachment_image_url($id, 'large')) . '" alt="' . esc_attr($name) . '" class="wp-image-' . $id . ' size-full"/></figure><div class="wp-block-media-text__content">' . $words . '</div></div><!-- /wp:media-text -->', $style, '80rem');

    // Opening: name, tagline and buttons on their colour, beside their best photo when there is one.
    $links = array_values(array_filter([$items ? [__('What we offer'), '#offer'] : null, $booking ? [__('Book a time'), '#book'] : null, [__('Get in touch'), $contactUrl]]));
    // A pale logo (made for a dark header) sits in the opening, on their colour, instead of in the header.
    $logoUrl = $paleLogo ? (string) wp_get_attachment_image_url($paleLogo, 'medium') : '';
    $words = ($logoUrl ? '<!-- wp:image {"id":' . $paleLogo . ',"width":"200px","sizeSlug":"medium"} --><figure class="wp-block-image size-medium is-resized"><img src="' . esc_url($logoUrl) . '" alt="' . esc_attr($name) . '" class="wp-image-' . $paleLogo . '" style="width:200px"/></figure><!-- /wp:image -->' : '')
        . '<!-- wp:heading {"level":1,"fontSize":"xxx-large"} --><h1 class="wp-block-heading has-xxx-large-font-size">' . esc_html($name) . '</h1><!-- /wp:heading -->'
        . ($has('tagline') ? '<!-- wp:paragraph {"fontSize":"medium"} --><p class="has-medium-font-size">' . esc_html((string) $brand['tagline']) . '</p><!-- /wp:paragraph -->' : '')
        . anypress_buttons(array_slice($links, 0, 2));
    $home = $heroPhoto ? $media($heroPhoto, $words, 'brand', 'Hero') : anypress_section('Hero', '<!-- wp:group {"style":{"spacing":{"blockGap":"var:preset|spacing|medium"}},"layout":{"type":"default"}} --><div class="wp-block-group">' . $words . '</div><!-- /wp:group -->', 'brand', '60rem');

    // What they offer, three to a row, a picture where it is big enough and a price only where their website prints one.
    if ($items) {
        // Items with a picture first, so the rows with pictures sit together.
        $cards = [];
        foreach ($items as $item) {
            $cards[] = [$item, anypress_visitor_item_picture($item)];
        }
        usort($cards, static fn (array $a, array $b): int => ($b[1] > 0) <=> ($a[1] > 0));
        $grid = '';
        foreach ($cards as [$item, $id]) {
            $grid .= '<!-- wp:group {"style":{"spacing":{"blockGap":"var:preset|spacing|small"}},"layout":{"type":"default"}} --><div class="wp-block-group">'
                . ($id ? $picture($id, (string) $item['name']) : '<!-- wp:separator {"className":"is-style-wide"} --><hr class="wp-block-separator has-alpha-channel-opacity is-style-wide"/><!-- /wp:separator -->')
                . '<!-- wp:heading {"level":3,"fontSize":"medium"} --><h3 class="wp-block-heading has-medium-font-size">' . esc_html((string) $item['name']) . '</h3><!-- /wp:heading -->'
                . (!empty($item['description']) ? '<!-- wp:paragraph {"textColor":"secondary"} --><p class="has-secondary-color has-text-color">' . esc_html((string) $item['description']) . '</p><!-- /wp:paragraph -->' : '')
                . (!empty($item['price']) ? '<!-- wp:paragraph --><p><strong>' . esc_html((string) $item['price']) . '</strong></p><!-- /wp:paragraph -->' : '')
                . '</div><!-- /wp:group -->';
        }
        $home .= anypress_section('Your offer', anypress_titles(__('What we offer')) . '<!-- wp:group {"align":"wide","style":{"spacing":{"blockGap":"var:preset|spacing|x-large"}},"layout":{"type":"grid","columnCount":3,"minimumColumnWidth":"15rem"}} --><div class="wp-block-group alignwide">' . $grid . '</div><!-- /wp:group -->', '', '80rem', 'offer');
    }

    // About: their own words, beside their second photo.
    $aboutPhoto = $photos[1] ?? 0;
    $aboutText = anypress_titles(sprintf(__('About %s'), $name)) . '<!-- wp:paragraph {"fontSize":"medium"} --><p class="has-medium-font-size">' . esc_html($about) . '</p><!-- /wp:paragraph -->';
    if ($about !== '') {
        $home .= $aboutPhoto ? $media($aboutPhoto, $aboutText, 'tint', 'Your about') : anypress_section('Your about', $aboutText, 'tint', '44rem');
    }
    $more = array_slice($photos, $about !== '' && $aboutPhoto ? 2 : 1);

    // Booking and the shop (once it sells what they sell), then their posts and photos.
    $home .= $booking;
    if ($made) {
        $home .= anypress_embed(__('Shop'), '[fluent_cart_products per_page="6" paginator="numbers"]', 'shop');
    }
    $home .= $posts . $gallery($more);

    // The sign-up form, in their name.
    foreach (parse_blocks((string) get_post_field('post_content', $front)) as $block) {
        if (($block['attrs']['metadata']['name'] ?? '') === 'Newsletter') {
            $html = (string) preg_replace_callback('#(<h2\b[^>]*>).*?(</h2>)#s', static fn (array $m): string => $m[1] . esc_html(sprintf(__('Hear from %s'), $name)) . $m[2], serialize_block($block), 1);
            $home .= (string) preg_replace_callback('#(<p\b[^>]*>).*?(</p>)#s', static fn (array $m): string => $m[1] . esc_html__('News and offers now and then. Leave any time.') . $m[2], $html, 1);
            break;
        }
    }

    // Contact: how to reach them, on the dark closing band.
    $home .= anypress_section('Your contact', '<!-- wp:group {"style":{"spacing":{"blockGap":"var:preset|spacing|medium"}},"layout":{"type":"default"}} --><div class="wp-block-group">'
        . anypress_titles(sprintf(__('Work with %s'), $name), '', true)
        . ($reach ? '<!-- wp:paragraph {"align":"center","fontSize":"medium"} --><p class="has-text-align-center has-medium-font-size">' . esc_html(implode(' · ', array_column($reach, 1))) . '</p><!-- /wp:paragraph -->' : '')
        . anypress_buttons([[__('Get in touch'), $contactUrl]], true)
        . '</div><!-- /wp:group -->', 'dark', '44rem');

    kses_remove_filters();
    wp_update_post(['ID' => $front, 'post_content' => wp_slash($home)]);

    // About: their words and photos, or, with no words of theirs, the page goes.
    $aboutPage = get_page_by_path('about');
    if ($aboutPage) {
        wp_update_post(['ID' => $aboutPage->ID, 'post_status' => $about !== '' ? 'publish' : 'draft', 'post_content' => wp_slash(
            anypress_story(sprintf(__('About %s'), $name), [$about !== '' ? $about : $name])
            . $gallery($photos)
            . anypress_call_to_action(__('Say hello'), '', [[__('Contact us'), $contactUrl]])
        )]);
    }
    // Contact: how to reach them, and the contact form.
    if ($contact) {
        wp_update_post(['ID' => $contact->ID, 'post_content' => wp_slash(($reach ? anypress_features(__('Get in touch'), $reach, 'tint') : '') . anypress_contact_form())]);
    }
    kses_init();

    // The shop page stays in the menu even before it sells anything: it is what the site type is for.
    anypress_visitor_menu($x['menu'] ?? [], $has('about') ? $aboutPage : null, $contact, defined('FLUENTCART_VERSION'), $posts !== '');
    anypress_visitor_retire_sample_pages();
}

/**
 * The sample business's own pages that nothing of theirs replaced (Services, Intake, a law office's tables...) go to
 * draft, so their addresses no longer show the sample. A page is the sample's while its content still matches what
 * pages.php wrote (the _anypress_sample md5). The blog's own page stays: WordPress lists their posts on it.
 */
function anypress_visitor_retire_sample_pages(): void
{
    $keep = [(int) get_option('page_on_front'), (int) get_option('page_for_posts')];
    foreach (anypress_visitor_sample_pages() as $id) {
        if (!in_array($id, $keep, true)) {
            wp_update_post(['ID' => $id, 'post_status' => 'draft']);
        }
    }
}

/** Published pages still holding the sample's words, as pages.php wrote them. */
function anypress_visitor_sample_pages(): array
{
    $ids = get_posts(['post_type' => 'page', 'post_status' => 'publish', 'numberposts' => -1, 'fields' => 'ids', 'meta_key' => '_anypress_sample']);
    return array_values(array_filter($ids, static fn (int $id): bool => get_post_meta($id, '_anypress_sample', true) === md5((string) get_post_field('post_content', $id))));
}

/**
 * The menu: their own menu's words where a page of the demo matches (About, Contact, the shop, the blog, booking),
 * then the pages the site type has that their menu didn't name. The sample's own pages never.
 */
function anypress_visitor_menu(array $theirs, ?WP_Post $about, ?WP_Post $contact, bool $shop, bool $blog): void
{
    $menu = get_posts(['post_type' => 'wp_navigation', 'title' => 'Main menu', 'numberposts' => 1, 'suppress_filters' => true]);
    if (!$menu) {
        return;
    }
    // Only pages the site type shows (Bookings keeps FluentCart for gift vouchers, with its shop page unpublished).
    $shopPage = $shop ? get_page_by_path('shop') : null;
    $shopPage = $shopPage && $shopPage->post_status === 'publish' ? $shopPage : null;
    $blogPage = $blog ? (int) get_option('page_for_posts') : 0;
    $events = class_exists('\\FluentEvent\\App\\Services\\EventPageService') ? (int) \FluentEvent\App\Services\EventPageService::pageId('events_page_id') : 0;
    $events = $events && get_post_status($events) === 'publish' ? $events : 0;
    // [kind, page id, our label]
    $pages = array_values(array_filter([
        ['shop', $shopPage ? (int) $shopPage->ID : 0, __('Shop')],
        ['events', $events, get_the_title($events)],
        ['blog', $blogPage, __('Blog')],
        ['about', $about ? (int) $about->ID : 0, __('About')],
        ['contact', $contact ? (int) $contact->ID : 0, __('Contact')],
    ], static fn (array $p): bool => $p[1] > 0));
    $kinds = [
        'about' => '#^/(about|about-us|our-story|story|who-we-are|team|our-team)/?$#i',
        'contact' => '#^/(contact|contact-us|visit|location|locations|find-us)/?$#i',
        'shop' => '#^/(shop|store|products|collections)(/all)?/?$#i',
        'blog' => '#^/(blog|news|journal|articles|stories|posts)/?$#i',
        'events' => '#^/(events|calendar|whats-on)/?$#i',
    ];
    $label = [];
    foreach ($theirs as $link) {
        $path = (string) wp_parse_url((string) ($link['url'] ?? ''), PHP_URL_PATH);
        $text = trim((string) ($link['text'] ?? ''));
        foreach ($kinds as $kind => $re) {
            if ($text !== '' && !isset($label[$kind]) && preg_match($re, $path ?: '/')) {
                $label[$kind] = mb_substr($text, 0, 30);
            }
        }
    }
    $links = [];
    // The community portal (Community and Everything) stays where the menu had it.
    foreach (parse_blocks((string) $menu[0]->post_content) as $link) {
        if (($link['attrs']['kind'] ?? '') === 'custom' && function_exists('anypress_portal_url') && ($link['attrs']['url'] ?? '') === anypress_portal_url()) {
            $links[] = serialize_block($link);
        }
    }
    foreach ($pages as [$kind, $id, $ours]) {
        $links[] = '<!-- wp:navigation-link ' . wp_json_encode(['label' => $label[$kind] ?? $ours, 'type' => 'page', 'id' => $id, 'url' => (string) get_permalink($id), 'kind' => 'post-type'], JSON_UNESCAPED_SLASHES) . ' /-->';
    }
    wp_update_post(['ID' => $menu[0]->ID, 'post_content' => wp_slash(implode('', $links))]);
}
