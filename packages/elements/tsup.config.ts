import { defineConfig } from 'tsup';

export default defineConfig({
  // Four public entry points = four subpath exports:
  //   "."               -> src/index.ts   (everything)
  //   "./token-manager" -> src/token-manager.ts (zero deps, no React)
  //   "./chat"          -> src/chat.tsx   (React component)
  //   "./verification"  -> src/verification/index.tsx (React component)
  entry: {
    index: 'src/index.ts',
    'token-manager': 'src/token-manager.ts',
    chat: 'src/chat.tsx',
    verification: 'src/verification/index.tsx',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2020',
  external: ['react', 'react-dom', '@gemina/sdk'],
  // The markdown parser behind <GeminaChat> answers is built into the output
  // (a dev dependency, pinned to one exact version): installing the package
  // adds nothing to the host's tree, and an upgrade of the parser is a
  // release of this package, with its tests run against the new version.
  noExternal: ['markdown-to-jsx'],
});
