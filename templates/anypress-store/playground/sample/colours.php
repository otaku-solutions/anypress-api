<?php
/**
 * A business's colours in the theme's palette (prospect.php), and what test/playground/visitor-check.php checks them by.
 */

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

/** The colour mixed toward black by $black (0 to 1). */
function anypress_prospect_shade(string $hex, float $black): string
{
    $out = '#';
    foreach (str_split(substr($hex, 1), 2) as $pair) {
        $out .= str_pad(dechex((int) round(hexdec($pair) * (1 - $black))), 2, '0', STR_PAD_LEFT);
    }
    return $out;
}

/**
 * The theme's two brand colours from a website's colours: primary (buttons and the brand section, white text on it)
 * and primary-alt (buttons on dark sections and the second brand section, dark text on it). A brand colour too light
 * for white text is darkened a little for primary when that keeps it close, and is primary-alt as it is; greys are
 * used only when the website has no colour of its own.
 */
function anypress_prospect_colours(array $colors): array
{
    $list = [];
    foreach (['primary', 'accent', 'link', 'secondary', 'textPrimary'] as $role) {
        $hex = strtolower((string) ($colors[$role] ?? ''));
        if (anypress_prospect_luminance($hex) !== null && !in_array($hex, $list, true)) {
            $list[] = $hex;
        }
    }
    $chroma = static fn (string $hex): float => (max($rgb = array_map('hexdec', str_split(substr($hex, 1), 2))) - min($rgb)) / 255;
    $primary = '';
    $alt = '';
    foreach ($list as $hex) {
        if ($chroma($hex) < 0.15) {
            continue;
        }
        $l = (float) anypress_prospect_luminance($hex);
        if (anypress_prospect_takes_white($hex)) {
            $primary = $primary ?: $hex;
            continue;
        }
        if (!$primary && 1.05 / ($l + 0.05) >= 2.5) {
            for ($black = 0.05; $black < 0.6 && !anypress_prospect_takes_white($primary = anypress_prospect_shade($hex, $black)); $black += 0.05);
        }
        // Dark text (the theme's main, near black) reads on it.
        if (!$alt && ($l + 0.05) / 0.058 >= 4.5) {
            $alt = $hex;
        }
    }
    if (!$primary) {
        foreach ($list as $hex) {
            if (anypress_prospect_takes_white($hex)) {
                $primary = $hex;
                break;
            }
        }
    }
    return ['primary' => $primary, 'alt' => $alt, 'own' => $primary !== '' && $chroma($primary) >= 0.15];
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
