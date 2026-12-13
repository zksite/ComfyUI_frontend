try {
  await import('./main')
} catch (error) {
  console.error('[workbuddy] failed to initialize', error)
}

export {}
