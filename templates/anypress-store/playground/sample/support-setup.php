<?php
/**
 * Fluent Support's first agent, mailbox and portal page, in a request of their own before the tickets: Fluent Support
 * keeps its business settings for the rest of a request (Helper::getBusinessSettings), so the ticket emails of a later
 * request get the portal page's link.
 */
$admin = wp_get_current_user();
if (!\FluentSupport\App\Services\Helper::getAgentByUserId($admin->ID)) {
    FluentSupportApi('agents')->createAgentWithOrWithoutWpUser([
        'email' => $admin->user_email,
        'first_name' => $admin->first_name ?: 'Site',
        'last_name' => $admin->last_name ?: 'Owner',
        'user_id' => $admin->ID,
    ]);
}
// Its first mailbox and portal page, through Fluent Support's own setup screen (stores get both from presets.php and
// the store's first boot). Without a mailbox wp-admin shows that setup screen instead of the tickets.
if (!\FluentSupport\App\Models\MailBox::first()) {
    $portalPage = (int) ((new \FluentSupport\App\Services\EmailNotification\Settings())->globalBusinessSettings()['portal_page_id'] ?? 0);
    [$status, $setup] = anypress_sample_api('POST', '/fluent-support/v2/settings/setup', [
        'mailbox' => ['name' => get_bloginfo('name'), 'email' => get_option('admin_email'), 'box_type' => 'web'],
        'global_settings' => $portalPage ? ['portal_page_id' => $portalPage] : ['create_portal_page' => 'yes'],
    ]);
    if ($status !== 200) {
        echo 'Sample support-setup: ' . $status . ' ' . wp_json_encode($setup) . "\n";
    }
}

