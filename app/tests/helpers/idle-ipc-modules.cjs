const noop = () => {};

/** Mocks for the modules every IPC handler may call: no remote host, no prefetch, no display checks. */
function idleIpcModules() {
  return {
    "./remote-host": {
      cancelRemoteMoviePrefetch: noop,
      fetchRemoteMovieInfo: async () => null,
      getCachedRemoteMovie: () => null,
      getRemoteHostState: () => ({ enabled: false, url: "" }),
      getRemoteLibraryFiles: async () => [],
      getRemoteMovieDescription: () => null,
      getRemoteShowDescription: () => null,
      handleRemoteHostWake: noop,
      isRemoteHostEnabled: () => false,
      isRemoteMoviePath: () => false,
      onRemoteHostStateChange: noop,
      parseRemoteMovieId: () => null,
      prefetchRemoteMovie: noop,
    },
    "./playback-prefetch": {
      cancelAllSpeculativePrefetches: noop,
      cancelSpeculativeMoviePrefetch: noop,
      noteMoviePlayed: noop,
      requestMoviePrefetch: noop,
      scheduleContinueWatchingPrefetch: noop,
    },
    "./windows-hdr": { prewarmWindowsHdr: noop },
    "./mac-hdr": { prewarmMacHdr: noop },
    "./hdr": { movieHdr: () => null, prepareHdrPlayback: async () => true },
  };
}

module.exports = { idleIpcModules };
