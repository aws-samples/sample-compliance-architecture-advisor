export interface RuntimeConfig {
  userPoolId: string;
  userPoolClientId: string;
  authProvider: string;
  hostedUiUrl: string;
  partition: string;
  region: string;
}

let cached: RuntimeConfig | null = null;
let fetching: Promise<RuntimeConfig> | null = null;

export async function getRuntimeConfig(apiUrl = ''): Promise<RuntimeConfig> {
  if (cached) return cached;
  if (fetching) return fetching;

  fetching = fetch(`${apiUrl}/api/pace/config`)
    .then(async (res) => {
      if (!res.ok) throw new Error(`/api/pace/config returned ${res.status}`);
      const config = (await res.json()) as RuntimeConfig;
      cached = config;
      return config;
    })
    .catch((err) => {
      fetching = null;
      throw err;
    });

  return fetching;
}

export function getCachedConfig(): RuntimeConfig | null {
  return cached;
}
