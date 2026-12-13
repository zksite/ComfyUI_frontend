import { mergeConfig } from 'vite'

import baseConfig from './vite.config.mts'

export default mergeConfig(baseConfig, {
  build: {
    rolldownOptions: {
      input: {
        index: 'index.html',
        workbuddy: 'workbuddy.html'
      }
    }
  }
})
