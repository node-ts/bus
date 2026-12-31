import { Bus, handlerFor } from '@node-ts/bus-core'
import { EncodeVideo, VideoEncodingStarted } from './messages/index.js'
import { taskScheduler } from './services/index.js'

declare const videoService: { encode(videoId: string): Promise<void> }

// #region renewal
// Handlers take up to 15 minutes
Bus.configure().withMaxLeaseRenewal(15 * 60_000)
// #endregion renewal

// #region naive
// Not recommended: the work is lost if it fails or the service restarts
export const encodeVideoInBackgroundHandler = handlerFor(
  EncodeVideo,
  ({ videoId }) => {
    setTimeout(() => {
      videoService.encode(videoId).catch(console.error)
    }, 0)
  }
)
// #endregion naive

// #region task
export const encodeVideoHandler = handlerFor(
  EncodeVideo,
  async ({ videoId }, _attributes, ctx) => {
    // Start a container task to do the work, and return straight away
    const taskId = await taskScheduler.runTask('video-encoder', [videoId])
    await ctx.publish(VideoEncodingStarted({ videoId, taskId }))
  }
)
// #endregion task
