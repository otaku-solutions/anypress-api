<?php
// wp eval-file shop.php: the online store ready to sell, as a store owner sets it up: Cash on delivery switched on and
// one published digital product, made through AnyPress Client's signed product route (the one the AI site tools use).
// Prints the product and checkout paths.
$admin = get_users(['role' => 'administrator', 'number' => 1])[0];
wp_set_current_user($admin->ID);
fluent_cart_update_option('fluent_cart_payment_settings_offline_payment', ['is_active' => 'yes', 'payment_mode' => 'live']);
$body = wp_json_encode(['products' => [['title' => 'Sourdough Loaf', 'description' => '<p>Baked every morning.</p>', 'url' => 'https://anypress.example/sourdough', 'variants' => [['price' => '8.50', 'sku' => 'SD-1']]]]]);
$request = new WP_REST_Request('POST', '/anypress-client/v1/site/products');
$request->set_header('content-type', 'application/json');
$request->set_body($body);
$t = (string) time();
$n = bin2hex(random_bytes(16));
$request->set_header('x-anypress-signature', "t=$t,n=$n,s=" . hash_hmac('sha256', implode("\n", [$t, $n, 'POST', '/anypress-client/v1/site/products', hash('sha256', $body)]), (string) getenv('ANYPRESS_SITE_KEY')));
$response = rest_do_request($request);
$id = $response->get_data()['results'][0]['id'] ?? null;
if (!$id) { echo 'SHOP FAIL ' . $response->get_status() . ' ' . wp_json_encode($response->get_data()) . "\n"; return; }
wp_update_post(['ID' => $id, 'post_status' => 'publish']);
\FluentCart\App\Models\ProductDetail::query()->where('post_id', $id)->update(['fulfillment_type' => 'digital']);
\FluentCart\App\Models\ProductVariation::query()->where('post_id', $id)->update(['fulfillment_type' => 'digital']);
$settings = get_option('fluent_cart_store_settings');
echo 'PRODUCT ' . wp_make_link_relative(get_permalink($id)) . "\n";
echo 'CHECKOUT ' . wp_make_link_relative(get_permalink($settings['checkout_page_id'] ?? 0)) . "\n";
