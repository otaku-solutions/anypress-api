<?php
/**
 * Plugin Name: FluentComments in the post templates
 * Description: Puts FluentComments' block after each Comments block of a block theme, as the AnyPress theme does on stores.
 *
 * FluentComments doesn't place itself on block themes, and once it handles a post type it turns away comments sent
 * through WordPress's own form. So when its block is registered, its block goes after each Comments block in the
 * theme's templates (the Block Hooks API, so it can still be moved or removed in the Site Editor). On a post
 * FluentComments handles only its block shows; on any other only the Comments block, as before. Does nothing
 * without FluentComments.
 */

add_filter('hooked_block_types', function ($hooked, $position, $anchor) {
    if ($position === 'after' && $anchor === 'core/comments' && fluent_playground_has_fluent_comments()) {
        $hooked[] = 'fluent-comments/comments';
    }
    return $hooked;
}, 10, 3);

// Marks the block put in here, so it only shows where FluentComments handles the post type.
add_filter('hooked_block_fluent-comments/comments', function ($block) {
    if ($block !== null) {
        $block['attrs']['className'] = 'fluent-playground-comments';
    }
    return $block;
});

add_filter('render_block_core/comments', function ($content, $block, $instance = null) {
    return fluent_playground_fluent_comments_handles($instance) ? '' : $content;
}, 10, 3);

add_filter('render_block_fluent-comments/comments', function ($content, $block, $instance = null) {
    if (($block['attrs']['className'] ?? '') !== 'fluent-playground-comments') {
        return $content;
    }
    return fluent_playground_fluent_comments_handles($instance) ? $content : '';
}, 10, 3);

function fluent_playground_has_fluent_comments()
{
    return class_exists('\FluentComments\App\Services\Helper')
        && WP_Block_Type_Registry::get_instance()->is_registered('fluent-comments/comments');
}

/** Whether FluentComments handles comments on the post a block renders for (its settings' post types). */
function fluent_playground_fluent_comments_handles($instance)
{
    if (!fluent_playground_has_fluent_comments()) {
        return false;
    }
    $postId = ($instance instanceof WP_Block && !empty($instance->context['postId'])) ? (int) $instance->context['postId'] : (int) get_the_ID();
    $type = $postId ? get_post_type($postId) : false;
    return $type && \FluentComments\App\Services\Helper::isFluentCommentsPostType($type);
}
