/**
 * The variables that change which region, credentials or endpoint the AWS SDK uses. The SDK ignores the access key
 * variables when `AWS_PROFILE` is set, and may call AWS to get the profile's credentials.
 */
const AWS_VARIABLES = [
  'AWS_REGION',
  'AWS_PROFILE',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_SQS',
  'AWS_ENDPOINT_URL_SNS',
  'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS',
  'AWS_USE_FIPS_ENDPOINT',
  'AWS_USE_DUALSTACK_ENDPOINT'
]

/**
 * Replaces the AWS settings in the environment with dummy credentials and an endpoint, so clients created without
 * settings of their own don't depend on the developer's
 * @param endpointUrl the `AWS_ENDPOINT_URL` to set, or `undefined` for none
 * @param region the `AWS_REGION` to set, or `undefined` for none
 * @returns a function that restores the environment
 */
export const isolateAwsEnvironment = (
  endpointUrl: string | undefined,
  region?: string
): (() => void) => {
  const previous = AWS_VARIABLES.map(name => [name, process.env[name]] as const)
  AWS_VARIABLES.forEach(name => delete process.env[name])
  process.env.AWS_ACCESS_KEY_ID = 'dummy_key_id'
  process.env.AWS_SECRET_ACCESS_KEY = 'dummy_access_key'
  if (endpointUrl !== undefined) {
    process.env.AWS_ENDPOINT_URL = endpointUrl
  }
  if (region !== undefined) {
    process.env.AWS_REGION = region
  }
  return () =>
    previous.forEach(([name, value]) => {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    })
}
