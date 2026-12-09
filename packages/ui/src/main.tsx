import React from 'react';
import { createRoot } from 'react-dom/client';
import { App as McpApp, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import './styles/tokens.css';
import { AppRoot } from './App.js';

export interface HostBridge {
  app: McpApp;
  initialLocale?: string;
}

async function bootstrap() {
  const mcpApp = new McpApp({ name: 'Clash Verge', version: '1.0.0' }, {});
  let hostLocale: string | undefined;

  mcpApp.onhostcontextchanged = (ctx) => {
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
    }
    if (ctx.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
  };

  try {
    await mcpApp.connect();
    const ctx = mcpApp.getHostContext();
    if (ctx?.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.dataset.theme = ctx.theme;
    }
    if (ctx?.styles?.variables) {
      applyHostStyleVariables(ctx.styles.variables);
    }
    hostLocale = ctx?.locale;
  } catch {
    hostLocale = navigator.language;
  }

  const rootEl = document.getElementById('root');
  if (!rootEl) return;
  createRoot(rootEl).render(
    <React.StrictMode>
      <AppRoot mcpApp={mcpApp} hostLocale={hostLocale} />
    </React.StrictMode>
  );
}

void bootstrap();
