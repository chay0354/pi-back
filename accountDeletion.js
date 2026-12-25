'use strict';

const muxVideo = require('./muxVideo');

/** Rows are removed table by table; a table that doesn't exist yet is skipped. */
function isMissingRelation(error) {
  return /does not exist|42P01|42703|schema cache|PGRST20[45]/i.test(
    `${error?.code || ''} ${error?.message || ''}`,
  );
}

async function must(promise, label) {
  const {data, error} = await promise;
  if (error) {
    if (isMissingRelation(error)) return [];
    throw new Error(`${label}: ${error.message}`);
  }
  return data || [];
}

function parsePublicStorageUrl(url) {
  const m = String(url || '').match(
    /\/storage\/v1\/object\/(?:public|sign)\/([^/?#]+)\/([^?#]+)/,
  );
  if (!m) return null;
  try {
    return {bucket: decodeURIComponent(m[1]), path: decodeURIComponent(m[2])};
  } catch (_) {
    return null;
  }
}

function urlList(...values) {
  return values
    .flat(3)
    .map(v => (v && typeof v === 'object' ? v.url || v.uri : v))
    .filter(v => typeof v === 'string' && v.trim())
    .map(v => v.trim());
}

/** Best effort: the account is already gone when this runs. */
async function removeMedia(supabase, urls, muxAssetIds) {
  // Demo and office accounts can share a picture; keep files another ad still shows.
  const candidates = [...new Set(urls)].filter(parsePublicStorageUrl);
  const byBucket = new Map();
  for (const url of candidates) {
    const checks = await Promise.all([
      supabase.from('ads').select('id').eq('main_image_url', url).limit(1),
      supabase.from('ads').select('id').eq('sales_image_url', url).limit(1),
      supabase.from('ads').select('id').eq('video_url', url).limit(1),
      supabase
        .from('ads')
        .select('id')
        .contains('additional_image_urls', JSON.stringify([url]))
        .limit(1),
      supabase.from('subscriptions').select('id').eq('profile_picture_url', url).limit(1),
      supabase.from('subscriptions').select('id').eq('company_logo_url', url).limit(1),
    ]);
    if (checks.some(c => c.error || (c.data || []).length)) continue;
    const {bucket, path} = parsePublicStorageUrl(url);
    if (!byBucket.has(bucket)) byBucket.set(bucket, []);
    byBucket.get(bucket).push(path);
  }
  for (const [bucket, paths] of byBucket) {
    const {error} = await supabase.storage.from(bucket).remove(paths);
    if (error) console.warn('[account-delete] storage:', bucket, error.message);
  }
  for (const assetId of new Set(muxAssetIds.filter(Boolean))) {
    try {
      await muxVideo.deleteAsset(assetId);
    } catch (err) {
      console.warn('[account-delete] mux:', err.message);
    }
  }
}

async function leaveChats(supabase, refs) {
  const parts = await must(
    supabase.from('chat_participants').select('conversation_id').in('user_id', refs),
    'chat_participants',
  );
  const convIds = [...new Set(parts.map(p => p.conversation_id).filter(Boolean))];
  const mediaUrls = [];

  for (const convId of convIds) {
    const [conv] = await must(
      supabase
        .from('chat_conversations')
        .select('id, type, group_creator_email')
        .eq('id', convId),
      'chat_conversations',
    );
    const members = await must(
      supabase.from('chat_participants').select('user_id').eq('conversation_id', convId),
      'chat_participants',
    );
    const isGroup =
      String(conv?.type || '').trim().toLowerCase() === 'group' || members.length > 2;

    const sent = supabase
      .from('chat_messages')
      .select('media_url')
      .eq('conversation_id', convId)
      .not('media_url', 'is', null);
    const mediaRows = await must(
      isGroup ? sent.in('sender_id', refs) : sent,
      'chat_messages media',
    );
    mediaUrls.push(...mediaRows.map(r => r.media_url));

    if (!isGroup) {
      // Messages, participants and offers go with the conversation (ON DELETE CASCADE).
      await must(
        supabase.from('chat_conversations').delete().eq('id', convId),
        'chat_conversations',
      );
      continue;
    }

    // A group belongs to its other members too: remove only this person's part.
    await must(
      supabase
        .from('chat_messages')
        .delete()
        .eq('conversation_id', convId)
        .in('sender_id', refs),
      'chat_messages',
    );
    await must(
      supabase
        .from('chat_participants')
        .delete()
        .eq('conversation_id', convId)
        .in('user_id', refs),
      'chat_participants',
    );
    const rest = await must(
      supabase
        .from('chat_participants')
        .select('user_id, joined_at')
        .eq('conversation_id', convId)
        .order('joined_at', {ascending: true, nullsFirst: true}),
      'chat_participants',
    );
    if (!rest.length) {
      await must(
        supabase.from('chat_conversations').delete().eq('id', convId),
        'chat_conversations',
      );
    } else if (refs.includes(String(conv?.group_creator_email || '').trim().toLowerCase())) {
      const successor = rest[0].user_id;
      await must(
        supabase
          .from('chat_participants')
          .update({group_role: 'owner'})
          .eq('conversation_id', convId)
          .eq('user_id', successor),
        'chat_participants',
      );
      await must(
        supabase
          .from('chat_conversations')
          .update({group_creator_email: successor})
          .eq('id', convId),
        'chat_conversations',
      );
    }
  }

  await must(supabase.from('chat_messages').delete().in('sender_id', refs), 'chat_messages');
  await must(supabase.from('chat_messages').delete().in('receiver_id', refs), 'chat_messages');
  await must(
    supabase.from('chat_exclusive_offers').delete().in('broker_email', refs),
    'chat_exclusive_offers',
  );
  await must(
    supabase.from('chat_exclusive_offers').delete().in('owner_email', refs),
    'chat_exclusive_offers',
  );
  return mediaUrls;
}

async function deleteAuthUser(supabase, email) {
  for (let page = 1; page <= 20; page += 1) {
    const {data, error} = await supabase.auth.admin.listUsers({page, perPage: 200});
    if (error) throw error;
    const users = data?.users || [];
    const found = users.find(u => (u.email || '').trim().toLowerCase() === email);
    if (found) {
      const {error: delErr} = await supabase.auth.admin.deleteUser(found.id);
      if (delErr) throw delErr;
      return;
    }
    if (users.length < 200) return;
  }
}

/**
 * Permanently removes one account and everything it published or wrote.
 * The caller must already have checked that the request comes from its owner.
 * The subscriptions row goes last, so a failure midway can simply be retried.
 */
async function deleteAccount(supabase, sub) {
  const id = String(sub.id);
  const email = String(sub.email || '').trim().toLowerCase();
  // Chat, likes and comments identify a person by email or by account id.
  const refs = [...new Set([email, id.toLowerCase()].filter(Boolean))];
  const urls = urlList(
    sub.profile_picture_url,
    sub.company_logo_url,
    sub.directory_cover_url,
    sub.video_url,
    sub.additional_images_urls || [],
  );
  const muxIds = [sub.mux_asset_id];

  const adColumns =
    'id, main_image_url, sales_image_url, bnb_business_logo_url, additional_image_urls, video_url, mux_asset_id';
  const ads = [
    ...(await must(supabase.from('ads').select(adColumns).eq('subscription_id', id), 'ads')),
    ...(await must(supabase.from('ads').select(adColumns).eq('owner_id', id), 'ads')),
  ];
  const adIds = [...new Set(ads.map(a => a.id))];
  for (const ad of ads) {
    urls.push(
      ...urlList(
        ad.main_image_url,
        ad.sales_image_url,
        ad.bnb_business_logo_url,
        ad.additional_image_urls || [],
        ad.video_url,
      ),
    );
    muxIds.push(ad.mux_asset_id);
  }

  const stories = await must(
    supabase.from('stories').select('media_url, mux_asset_id').eq('subscription_id', id),
    'stories',
  );
  urls.push(...urlList(stories.map(s => s.media_url)));
  muxIds.push(...stories.map(s => s.mux_asset_id));

  // This person's comments on other people's posts, and those posts' counters.
  const comments = await must(
    supabase
      .from('post_comments')
      .select('id, ad_id, comment_image_url')
      .in('user_id', refs),
    'post_comments',
  );
  urls.push(...urlList(comments.map(c => c.comment_image_url)));
  await must(supabase.from('post_comments').delete().in('user_id', refs), 'post_comments');
  for (const adId of new Set(comments.map(c => c.ad_id))) {
    if (!adId || adIds.includes(adId)) continue;
    const {count, error} = await supabase
      .from('post_comments')
      .select('id', {count: 'exact', head: true})
      .eq('ad_id', adId);
    if (!error) await supabase.from('ads').update({comment_count: count || 0}).eq('id', adId);
  }

  for (const table of ['post_comment_reactions', 'post_likes', 'ad_likes']) {
    await must(supabase.from(table).delete().in('user_id', refs), table);
  }

  urls.push(...urlList(await leaveChats(supabase, refs)));

  if (adIds.length) {
    await must(supabase.from('listing_boosts').delete().in('ad_id', adIds), 'listing_boosts');
    // Comments, likes and reactions on the ads go with them (ON DELETE CASCADE).
    await must(supabase.from('ads').delete().in('id', adIds), 'ads');
  }

  const byId = [
    ['listing_boosts', 'subscription_id'],
    ['profile_reviews', 'target_subscription_id'],
    ['profile_reviews', 'reviewer_subscription_id'],
    ['user_search_history', 'user_subscription_id'],
    ['user_search_history', 'target_subscription_id'],
    ['company_reports', 'reported_subscription_id'],
    ['company_reports', 'reporter_subscription_id'],
    ['user_follows', 'follower_subscription_id'],
    ['user_follows', 'following_subscription_id'],
    ['user_follow_requests', 'requester_subscription_id'],
    ['user_follow_requests', 'target_subscription_id'],
    ['user_blocks', 'blocker_subscription_id'],
    ['user_blocks', 'blocked_subscription_id'],
    ['stories', 'subscription_id'],
    ['improvements_feedback', 'created_by_subscription_id'],
    ['push_tokens', 'subscription_id'],
  ];
  for (const [table, column] of byId) {
    await must(supabase.from(table).delete().eq(column, id), table);
  }
  if (email) {
    await must(supabase.from('push_tokens').delete().eq('user_email', email), 'push_tokens');
    await must(
      supabase.from('company_reports').delete().eq('reporter_email', email),
      'company_reports',
    );
    await must(
      supabase.from('improvements_feedback').delete().eq('created_by_email', email),
      'improvements_feedback',
    );
    try {
      await deleteAuthUser(supabase, email);
    } catch (err) {
      console.warn('[account-delete] auth user:', err.message);
    }
  }

  const {error} = await supabase.from('subscriptions').delete().eq('id', id);
  if (error) throw new Error(`subscriptions: ${error.message}`);

  try {
    await removeMedia(supabase, urls, muxIds);
  } catch (err) {
    console.warn('[account-delete] media:', err.message);
  }
}

module.exports = {deleteAccount};
