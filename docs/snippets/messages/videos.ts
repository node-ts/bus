import { Command, Event } from '@node-ts/bus-messages'

/**
 * Encode an uploaded video, which can take up to an hour
 */
export class EncodeVideo extends Command {
  static readonly NAME = 'my-app/videos/encode-video'
  readonly $name = EncodeVideo.NAME
  $version = 0

  constructor(readonly videoId: string) {
    super()
  }
}

/**
 * A task that encodes a video was started
 */
export class VideoEncodingStarted extends Event {
  static readonly NAME = 'my-app/videos/video-encoding-started'
  readonly $name = VideoEncodingStarted.NAME
  $version = 0

  constructor(
    readonly videoId: string,
    readonly taskId: string
  ) {
    super()
  }
}

/**
 * A video was encoded
 */
export class VideoEncoded extends Event {
  static readonly NAME = 'my-app/videos/video-encoded'
  readonly $name = VideoEncoded.NAME
  $version = 0

  constructor(readonly videoId: string) {
    super()
  }
}
