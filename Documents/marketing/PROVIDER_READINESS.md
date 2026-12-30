# Marketing provider readiness

What each channel can do through Cubigent. This table must equal `PROVIDER_CEILING` in `src/config/marketing.ts`
(a unit test enforces it). A capability is listed only where real, tested code backs it; granted scopes, feature
flags and connection health can only remove capabilities from this list, never add.

LinkedIn, X, TikTok, YouTube and Google Analytics are built to each provider's documentation but have not been run
against the live services; they are off by default and need the provider's approval first.

| Provider | Capabilities |
|---|---|
| facebook | publish_text, publish_image, publish_video, read_comments, reply_to_comment, moderate_comments, read_conversations, send_reply, read_insights |
| instagram | publish_image, publish_video, publish_carousel, read_comments, reply_to_comment, moderate_comments, read_conversations, send_reply, read_insights |
| whatsapp | read_conversations, send_reply, read_templates, send_template |
| linkedin | publish_text |
| x | publish_text |
| tiktok | publish_video |
| youtube | publish_video |
| google_analytics | read_insights |
| sandbox | all |
