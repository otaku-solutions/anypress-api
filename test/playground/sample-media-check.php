<?php
/**
 * CI check after a site type's demo is built: the sample's photos reached the media library and, where AM LottiePlayer
 * is on, the About page plays the sample animation from the media library.
 */
require '/wordpress/wp-load.php';

/** Every block in the list and inside it. */
function anypress_check_all_blocks(array $blocks): array
{
    $all = [];
    foreach ($blocks as $block) {
        $all[] = $block;
        array_push($all, ...anypress_check_all_blocks($block['innerBlocks']));
    }
    return $all;
}

/** Says why in the run's output, then fails the step. */
function anypress_check_fail(string $why): never
{
    echo $why, "\n";
    throw new RuntimeException($why);
}

$photos = get_posts(['post_type' => 'attachment', 'post_mime_type' => 'image', 'post_status' => 'any', 'numberposts' => 1, 'fields' => 'ids']);
if (!$photos) {
    anypress_check_fail('The sample added no photos to the media library.');
}
if (defined('AAMD_LOTTIE_SLUG')) {
    $about = get_page_by_path('about');
    $players = array_values(array_filter(
        anypress_check_all_blocks($about ? parse_blocks($about->post_content) : []),
        static fn (array $block): bool => 'gb/lottieplayer' === $block['blockName']
    ));
    if (!$players || !wp_get_attachment_url((int) ($players[0]['attrs']['id'] ?? 0))) {
        anypress_check_fail('The About page has no animation from the media library.');
    }
}
echo "Sample media check passed\n";
