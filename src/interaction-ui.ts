export function html(value: string) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

export function interactionPage(title: string, content: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(title)} | GChat</title><link rel="stylesheet" href="/interaction.css"></head><body><header><strong class="brand">GChat</strong><span>Identity provider</span></header><main><h1>${html(title)}</h1>${content}</main></body></html>`;
}

export function loginPage(options: { uid: string; client: string; scopes: string; wallet: string; token: string; expiresAt: number }) {
  const { uid, client, scopes, wallet, token, expiresAt } = options;
  const path = `/interaction/${encodeURIComponent(uid)}`;
  return interactionPage('Sign in with your wallet', `<section aria-labelledby="request-heading"><h2 id="request-heading">Requesting application</h2><p class="client">${html(client)}</p><h2>Requested access</h2><ul class="scopes">${scopes.split(/\s+/).filter(Boolean).map(scope => `<li><code>${html(scope)}</code></li>`).join('')}</ul></section>
<section aria-labelledby="persona-heading"><h2 id="persona-heading">Choose a persona</h2><p>No persona selected. Choose and approve a persona in your wallet for this sign-in.</p><div class="actions"><button id="approve" data-wallet="${html(wallet)}" data-token="${html(token)}" data-expires="${expiresAt}">Open wallet</button><button id="cancel" class="secondary">Cancel sign-in</button></div><p id="status" role="status" aria-live="polite" aria-atomic="true">Ready to connect to your wallet.</p><a id="retry" href="${path}" hidden>Choose another persona / try again</a></section>
<form id="redirect-wallet" method="post" action="${html(wallet)}/approval"><input type="hidden" name="token" value="${html(token)}"><button class="secondary">Continue in this tab</button></form>
<form id="result" method="post" action="${path}/wallet"><input type="hidden" name="token" value="${html(token)}"></form>
<noscript><p>JavaScript is required for wallet approval. CLI diagnostics remain available.</p></noscript><details><summary>CLI diagnostics</summary><form method="get" action="${path}" autocomplete="off"><label for="persona">Persona ID</label><input id="persona" name="persona" required autocomplete="off" spellcheck="false"><button class="secondary">Create signing challenge</button></form></details><script src="/wallet-login.js" defer></script>`);
}

export function interactionFailure(title: string, message: string, retry?: string) {
  return interactionPage(title, `<p role="alert">${html(message)}</p>${retry ? `<a href="${html(retry)}">Try sign-in again</a>` : '<p>Return to the requesting application and start a new sign-in.</p>'}`);
}
