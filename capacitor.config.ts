import type { CapacitorConfig } from '@capacitor/cli'

const config: CapacitorConfig = {
  appId: 'org.angenesis.eln',
  appName: '溯光·格物',
  webDir: 'web/dist',
  android: {
    loggingBehavior: 'none',
    allowMixedContent: false,
    webContentsDebuggingEnabled: false,
  },
}

export default config
