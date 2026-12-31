import { defineCommand, defineEvent } from '@node-ts/bus-messages'

/**
 * Encode an uploaded video, which can take up to an hour
 */
export const EncodeVideo = defineCommand('my-app/videos/encode-video')<{
  videoId: string
}>()

/**
 * A task that encodes a video was started
 */
export const VideoEncodingStarted = defineEvent(
  'my-app/videos/video-encoding-started'
)<{ videoId: string; taskId: string }>()

/**
 * A video was encoded
 */
export const VideoEncoded = defineEvent('my-app/videos/video-encoded')<{
  videoId: string
}>()
