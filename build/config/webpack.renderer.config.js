/**
 * Webpack Renderer Process Configuration
 * Electron renderer process (Chromium/Browser environment)
 * 
 * Design Philosophy:
 * - React-based UI with hot reload for rapid iteration
 * - CSS Modules for style encapsulation
 * - Code splitting for optimal initial load
 * - Security-conscious content policies
 */

const path = require('path');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const { merge } = require('webpack-merge');
const common = require('./webpack.common');

const rootDir = path.resolve(__dirname, '../..');
const isDevelopment = process.env.NODE_ENV !== 'production';
// Same variable scripts/dev.sh and src/main/config.ts read.
const devPort = Number(process.env.VOLARY_DEV_PORT) || 3000;

module.exports = merge(common, {
  target: 'web',
  resolve: {
    fallback: {
      // Exact entry first: webpack-dev-server's ESM client imports
      // 'process/browser' without an extension, which ESM resolution rejects,
      // so it falls through to these fallbacks. The bare 'process' key matches
      // by prefix and would rewrite it to '.../process/browser.js/browser'.
      'process/browser': require.resolve('process/browser'),
      process: require.resolve('process/browser'),
    },
  },
  
  entry: {
    renderer: path.resolve(rootDir, 'src/renderer/index.tsx'),
  },

  output: {
    path: path.resolve(rootDir, 'dist'),
    filename: '[name].js',
    publicPath: isDevelopment ? `http://localhost:${devPort}/` : './',
    globalObject: 'globalThis',
  },

  module: {
    rules: [
      {
        test: /\.module\.css$/,
        use: [
          'style-loader',
          {
            loader: 'css-loader',
            options: {
              modules: {
                localIdentName: isDevelopment
                  ? '[path][name]__[local]--[hash:base64:5]'
                  : '[hash:base64:8]',
              },
              importLoaders: 1,
            },
          },
          'postcss-loader',
        ],
      },
    ],
  },

  plugins: [
    new HtmlWebpackPlugin({
      template: path.resolve(rootDir, 'src/renderer/index.html'),
      inject: 'body',
      scriptLoading: 'defer',
      meta: isDevelopment ? {
        'Content-Security-Policy': {
          'http-equiv': 'Content-Security-Policy',
          content: "default-src 'self' 'unsafe-inline' http://localhost:*; script-src 'self' 'unsafe-inline'; connect-src 'self' ws://localhost:* http://localhost:11434 http://127.0.0.1:11434; img-src 'self' data: blob: https: http://localhost:*; media-src 'self' blob:;",
        },
      } : {
        // The UI loads from file://, where the CSP response header from the
        // main process may not apply; the meta tag always does.
        'Content-Security-Policy': {
          'http-equiv': 'Content-Security-Policy',
          content: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' http://localhost:11434 http://127.0.0.1:11434; object-src 'none'; base-uri 'none';",
        },
      },
    }),

    // Provide Node.js globals for browser environment
    new webpack.ProvidePlugin({
      process: 'process/browser',
      Buffer: ['buffer', 'Buffer'],
    }),

    new webpack.DefinePlugin({
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV || 'development'),
      'process.env.VOLARY_VERSION': JSON.stringify(require('../../package.json').version),
    }),

    // Shim 'global' for libraries that expect Node.js environment
    new webpack.BannerPlugin({
      banner: 'if(typeof globalThis.global==="undefined"){globalThis.global=globalThis;}',
      raw: true,
      entryOnly: false,
    }),
  ],

  devServer: {
    port: devPort,
    hot: true,
    compress: true,
    historyApiFallback: true,
    headers: {
      'Access-Control-Allow-Origin': '*',
    },
    client: {
      overlay: {
        errors: true,
        warnings: false,
      },
    },
  },

  // No eval-based source maps: they force 'unsafe-eval' into the dev CSP,
  // which trips Electron's insecure-CSP warning.
  devtool: isDevelopment ? 'cheap-module-source-map' : 'source-map',

  // Dev bundles are unminified (React dev build alone is >1 MiB); size
  // budgets only mean something for the production build.
  ...(isDevelopment ? { performance: { hints: false } } : {}),

  optimization: {
    splitChunks: {
      chunks: 'all',
      cacheGroups: {
        vendor: {
          test: /[\\/]node_modules[\\/]/,
          name: 'vendors',
          priority: 10,
        },
        common: {
          minChunks: 2,
          priority: 5,
          reuseExistingChunk: true,
        },
      },
    },
    runtimeChunk: 'single',
    minimize: !isDevelopment,
  },
});
