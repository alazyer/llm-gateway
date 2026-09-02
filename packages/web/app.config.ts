export default defineAppConfig({
  // Align Nuxt UI's semantic `primary` token with the app's teal brand color,
  // so `color="primary"` on UButton/UAlert/etc. matches the hand-built teal→indigo
  // headers instead of falling back to Nuxt UI's green default.
  ui: {
    colors: {
      primary: "teal",
      neutral: "slate",
    },
  },
});
