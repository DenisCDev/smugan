// What `smugan check` reported on popular open-source repositories, at the commit linked,
// after reading each finding and leaving out test fixtures and code marked as intentional.
// The gate messages are verbatim; snippets are trimmed ("..." marks a cut). Ordered by impact:
// the landing page shows the first four, /found/ shows them all.
import type { Lang } from './copy';

export type Catch = { repo: string; rule: string; path: string; line: number; permalink: string; gate: string; snippet: string; why: Record<Lang, string>; reported?: string; fixed?: string };

export const catches: Catch[] = [
	{
		"repo": "microsoft/vscode",
		"rule": "fetch-timeout",
		"path": "src/vs/platform/webContentExtractor/node/sharedWebContentExtractorService.ts",
		"reported": "https://github.com/microsoft/vscode/issues/349738",
		"line": 29,
		"permalink": "https://github.com/microsoft/vscode/blob/611b35ef9426aa923ab27590d0c2cecd4bc14baa/src/vs/platform/webContentExtractor/node/sharedWebContentExtractorService.ts#L29",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "async readImageWithMetadata(uri: URI, token: CancellationToken): Promise<...> {\n\tif (token.isCancellationRequested) {\n\t\treturn undefined;\n\t}\n\tconst response = await fetch(uri.toString(true), {\n...",
		"why": {
			"en": "Dropping, attaching or copying an image URL in Chat fetches it from an arbitrary host with no deadline; the cancellation token is checked once before the request and never wired to it, and every UI entry point passes CancellationToken.None, so a stalled host leaves the image pending with no way to abort it.",
			"pt-BR": "Arrastar, anexar ou copiar a URL de uma imagem no Chat a baixa de qualquer host sem prazo; o token de cancelamento só é checado antes da requisição e nunca chega ao fetch, e todos os pontos de entrada da interface passam CancellationToken.None, então um host travado deixa a imagem pendurada sem como abortar."
		}
	},
	{
		"repo": "immich-app/immich",
		"rule": "fetch-timeout",
		"path": "server/src/repositories/oauth.repository.ts",
		"line": 139,
		"permalink": "https://github.com/immich-app/immich/blob/645d2b8fd1a426fa6e9d88fc238ab38172580c21/server/src/repositories/oauth.repository.ts#L139",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "async getProfilePicture(url: string) {\n  const response = await fetch(url);\n  if (!response.ok) {\n    throw new Error(`Failed to fetch picture: ${response.statusText}`);\n  }\n  return response.arrayBuffer();",
		"why": {
			"en": "The OAuth callback awaits this download of the IdP's `picture` claim before it issues the session, and the surrounding try/catch only handles errors, not hangs: if the picture host stalls, a user's first OAuth login hangs until Node fetch's own five-minute default gives up.",
			"pt-BR": "O callback de OAuth espera este download da claim `picture` do provedor antes de criar a sessão, e o try/catch ao redor só trata erro, não travamento: se o host da foto não responde, o primeiro login OAuth do usuário fica parado até o limite padrão de cinco minutos do fetch do Node."
		}
	},
	{
		"repo": "openai/codex",
		"rule": "swallowed-error",
		"path": "codex-rs/core/src/thread_manager.rs",
		"reported": "https://github.com/openai/codex/issues/63260",
		"line": 2367,
		"permalink": "https://github.com/openai/codex/blob/ba1c17f9600a44d7dadb0b867690a9d936150e8d/codex-rs/core/src/thread_manager.rs#L2367",
		"gate": "`Err(_)` answers with `SessionInstructions::default()` — the failure reads as \"no data\"; return the error with `?`, or log it (`Err(e) => { tracing::warn!(...); ... }`) and say why the default is right",
		"snippet": "let inherited = match inherited_thread_id {\n    Some(thread_id) => match self.get_thread(thread_id).await {\n        Ok(thread) => thread.session.inherited_instructions().await,\n        Err(_) => SessionInstructions::default(),\n    },\n...\nif session_source.is_non_root_agent() {\n    inherited",
		"why": {
			"en": "A sub-agent takes its user and project (AGENTS.md) instructions only from its parent; when the parent lookup fails — the thread is no longer in the live registry or is internal — the sub-agent silently starts with empty instructions and nothing is logged, so it ignores the project's rules.",
			"pt-BR": "Um subagente herda as instruções do usuário e do projeto (AGENTS.md) só do pai; quando a busca pelo pai falha — a thread já saiu do registro em memória ou é interna — o subagente começa em silêncio sem instrução nenhuma e nada vai para o log, então ignora as regras do projeto."
		}
	},
	{
		"repo": "twentyhq/twenty",
		"rule": "test-weakening",
		"path": "packages/twenty-server/test/integration/graphql/suites/query-complexity/query-complexity.integration-spec.ts",
		"reported": "https://github.com/twentyhq/twenty/issues/31157",
		"line": 39,
		"permalink": "https://github.com/twentyhq/twenty/blob/5e6ff7b86e10b1b47cd2cbaa4522d1b1dfb6fc48/packages/twenty-server/test/integration/graphql/suites/query-complexity/query-complexity.integration-spec.ts#L39",
		"gate": "it.only focuses this test and silently skips the rest of the suite — remove it before finishing",
		"snippet": "  it.only('should fail to execute a query with too many root resolvers', async () => {\n    const response = await makeGraphqlApiRequest({",
		"why": {
			"en": "A committed it.only makes Jest skip the other three tests in this suite, so the query-complexity limits that protect the GraphQL API from expensive queries are no longer exercised in CI.",
			"pt-BR": "Um it.only commitado faz o Jest pular os outros três testes da suíte, então os limites de complexidade que protegem a API GraphQL contra consultas caras deixaram de ser testados no CI."
		}
	},
	{
		"repo": "calcom/cal.com",
		"rule": "fetch-timeout",
		"path": "packages/features/webhooks/lib/sendPayload.ts",
		"reported": "https://github.com/calcom/cal.diy/issues/30625",
		"line": 312,
		"permalink": "https://github.com/calcom/cal.com/blob/ae027bb70e694e2d2c44569f398d6cbcee0389b1/packages/features/webhooks/lib/sendPayload.ts#L312",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "  const response = await fetch(subscriberUrl, {\r\n    method: \"POST\",\r\n...\n    },\r\n    redirect: \"manual\",\r\n    body,\r",
		"why": {
			"en": "Webhook delivery POSTs to a subscriber URL that any user registers, with no deadline, so a slow or tarpitting endpoint holds the booking-path worker for up to undici's 300 s default per event instead of failing fast.",
			"pt-BR": "A entrega de webhook faz POST para uma URL cadastrada por qualquer usuário sem prazo, então um endpoint lento ou proposital segura o processamento da reserva por até 300 s (padrão do undici) a cada evento, em vez de falhar rápido."
		}
	},
	{
		"repo": "calcom/cal.com",
		"rule": "fetch-timeout",
		"path": "packages/app-store/ics-feedcalendar/lib/CalendarService.ts",
		"reported": "https://github.com/calcom/cal.diy/issues/30625",
		"line": 86,
		"permalink": "https://github.com/calcom/cal.com/blob/ae027bb70e694e2d2c44569f398d6cbcee0389b1/packages/app-store/ics-feedcalendar/lib/CalendarService.ts#L86",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "  fetchCalendars = async (): Promise<{ url: string; vcalendar: ICAL.Component }[]> => {\r\n    const reqPromises = await Promise.allSettled(this.urls.map((x) => fetch(x).then((y) => [x, y])));\r\n    const reqs = reqPromises\r\n      .filter((x) => x.status === \"fulfilled\")\r\n      .map((x) => (x as PromiseFulfilledResult<[string, Response]>).value);\r\n    const res = await Promise.all(reqs.map((x) => x[1].text().then((y) => [x[0], y])));\r",
		"why": {
			"en": "Availability is computed by fetching user-supplied ICS feed URLs with no timeout, so one slow feed stalls every slot lookup on that user's public booking page for minutes.",
			"pt-BR": "A disponibilidade é calculada buscando URLs de feed ICS informadas pelo usuário sem timeout, então um único feed lento trava por minutos toda consulta de horários na página pública de agendamento."
		}
	},
	{
		"repo": "google-gemini/gemini-cli",
		"rule": "fetch-timeout",
		"path": "packages/core/src/mcp/oauth-utils.ts",
		"reported": "https://github.com/google-gemini/gemini-cli/issues/30412",
		"line": 281,
		"permalink": "https://github.com/google-gemini/gemini-cli/blob/eecccfcd5aff25de5e78135ca20f7abe3f566955/packages/core/src/mcp/oauth-utils.ts#L281",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "const validatedUrl = await validateOAuthEndpointUrl(resourceMetadataUrl, {\n  ...\n});\n\nconst response = await fetch(validatedUrl);\nif (!response.ok) {\n  return null;",
		"why": {
			"en": "When an MCP server answers 401, the CLI probes it with a 5-second HEAD and then follows the server-supplied resource_metadata URL with no deadline at all (same for the authorization-server metadata at :318), so one unresponsive metadata host stalls that server's OAuth setup instead of failing fast.",
			"pt-BR": "Quando um servidor MCP responde 401, a CLI o testa com um HEAD de 5 segundos e depois segue a URL resource_metadata informada pelo próprio servidor sem prazo nenhum (o mesmo vale para os metadados do servidor de autorização, linha 318), então um host de metadados mudo trava o OAuth daquele servidor em vez de falhar rápido."
		}
	},
	{
		"repo": "TryGhost/Ghost",
		"rule": "test-weakening",
		"path": "ghost/test/unit/server/web/shared/dynamic-redirect-manager.test.js",
		"reported": "https://github.com/TryGhost/Ghost/pull/33209",
		"line": 71,
		"permalink": "https://github.com/TryGhost/Ghost/blob/613506b5c52a394525ccd76d60a939959e8aa5f3/ghost/test/unit/server/web/shared/dynamic-redirect-manager.test.js#L71",
		"gate": "assertion compares a constant with itself and passes whatever the code does — assert the result of the code under test",
		"snippet": "manager.handleRequest(req, res, function next() {\n  assert(true, 'next should have been called');\n});\n\nassert.equal(headers, null);\nassert.equal(status, null);",
		"why": {
			"en": "The test says `next` must be called but only asserts `true` inside it, and the other checks (no headers, no redirect) also hold if the router never calls `next` at all, so a removed redirect that swallows the request passes this test and five copies of it.",
			"pt-BR": "O teste diz que `next` precisa ser chamado, mas só faz assert de `true` dentro dele, e as outras checagens (sem headers, sem redirect) também passam se o roteador nunca chamar `next`; um redirect removido que engole a requisição passa neste teste e em outras cinco cópias dele."
		}
	},
	{
		"repo": "grafana/grafana",
		"rule": "test-weakening",
		"path": "packages/grafana-o11y-ds-frontend/src/combineResponses.test.ts",
		"reported": "https://github.com/grafana/grafana/pull/138608",
		"line": 23,
		"permalink": "https://github.com/grafana/grafana/blob/411e93f81172f74d490d52ec5bc88aad27468b72/packages/grafana-o11y-ds-frontend/src/combineResponses.test.ts#L23",
		"gate": "assertion compares a constant with itself and passes whatever the code does — assert the result of the code under test",
		"snippet": "it('clones query responses', () => {\n  const clonedA = cloneQueryResponse(responseA);\n  expect(clonedA).not.toBe(responseA);\n  expect(clonedA).toEqual(clonedA);\n});",
		"why": {
			"en": "The only test of cloneQueryResponse compares the clone with itself, so it passes even if the clone drops frames, fields or values; the intended `toEqual(responseA)` is what would catch a clone that loses log data.",
			"pt-BR": "O único teste de cloneQueryResponse compara o clone com ele mesmo, então passa mesmo se o clone perder frames, campos ou valores; o `toEqual(responseA)` pretendido é o que pegaria um clone que perde dados de log."
		}
	},
	{
		"repo": "medusajs/medusa",
		"rule": "test-weakening",
		"path": "packages/modules/fulfillment/integration-tests/__tests__/fulfillment-module-service/fulfillment-set.spec.ts",
		"line": 107,
		"permalink": "https://github.com/medusajs/medusa/blob/f3c5aa7df5454b2dce097a11da7f88ba5923e71c/packages/modules/fulfillment/integration-tests/__tests__/fulfillment-module-service/fulfillment-set.spec.ts#L107",
		"gate": "assertion compares a constant with itself and passes whatever the code does — assert the result of the code under test",
		"snippet": "          const listedSets2 = await service.listFulfillmentSets(\r\n            {\r\n...\n          expect(listedSets2).toEqual(listedSets2)\r",
		"why": {
			"en": "The assertion compares listedSets2 with itself instead of with listedSets, so the check that listing is deterministic in order always passes even if ordering breaks.",
			"pt-BR": "A asserção compara listedSets2 com ele mesmo em vez de com listedSets, então a verificação de que a listagem mantém a ordem sempre passa, mesmo se a ordenação quebrar."
		}
	},
	{
		"repo": "dubinc/dub",
		"rule": "empty-catch",
		"path": "apps/web/app/(ee)/api/shopify/integration/callback/route.ts",
		"reported": "https://github.com/dubinc/dub.link/issues/4799",
		"line": 83,
		"permalink": "https://github.com/dubinc/dub/blob/6b463b4bdd9ed2fd9aa416f67b5b77d317b1471e/apps/web/app/(ee)/api/shopify/integration/callback/route.ts#L83",
		"gate": "empty catch swallows the error — handle it, rethrow, or log with context; never fail silently",
		"snippet": "      if (body.action === \"disconnect\") {\r\n        try {\r\n          await prisma.installedIntegration.delete({\r\n            where: {\r\n...\n        } catch {}\r",
		"why": {
			"en": "On Shopify disconnect a failed delete (e.g. the integration was installed by another workspace member, since the key includes userId) is swallowed and the route still returns success, leaving the encrypted Shopify access token active.",
			"pt-BR": "Ao desconectar o Shopify, uma falha na exclusão (por exemplo, integração instalada por outro membro, já que a chave inclui userId) é engolida e a rota responde sucesso, mantendo ativo o token de acesso do Shopify."
		}
	},
	{
		"repo": "openstatusHQ/openstatus",
		"rule": "fetch-timeout",
		"path": "packages/notifications/pagerduty/src/index.ts",
		"reported": "https://github.com/openstatusHQ/openstatus/issues/3135",
		"line": 40,
		"permalink": "https://github.com/openstatusHQ/openstatus/blob/090709ad0a4c838215c321cf3d0cb76447cd4b5d/packages/notifications/pagerduty/src/index.ts#L40",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "    const res = await fetch(\"https://events.pagerduty.com/v2/enqueue\", {\r\n      method: \"POST\",\r\n      body: JSON.stringify(event),\r\n    });\r\n    if (!res.ok) {\r\n      console.log(`Failed to send alert notification: ${res.statusText}`);\r",
		"why": {
			"en": "Down-alerts to PagerDuty have no deadline, so a degraded PagerDuty API delays or stalls the incident notification a monitoring product exists to deliver (same pattern in the Opsgenie, Telegram and Twilio senders).",
			"pt-BR": "Os alertas de queda para o PagerDuty não têm prazo, então uma API do PagerDuty degradada atrasa ou trava justamente a notificação de incidente que um produto de monitoramento existe para entregar (o mesmo padrão aparece nos envios para Opsgenie, Telegram e Twilio)."
		}
	},
	{
		"repo": "outline/outline",
		"rule": "fetch-timeout",
		"path": "plugins/slack/server/processors/SlackProcessor.ts",
		"reported": "https://github.com/outline/outline/issues/14683",
		"fixed": "https://github.com/outline/outline/pull/14686",
		"line": 167,
		"permalink": "https://github.com/outline/outline/blob/ee3c88bc14a6f1bf91ce5230272d0b6d5062db89/plugins/slack/server/processors/SlackProcessor.ts#L167",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "    await fetch(integration.settings.url, {\r\n      method: \"POST\",\r\n      headers: {\r\n        \"Content-Type\": \"application/json\",\r\n      },\r",
		"why": {
			"en": "Every document publish/update posts to the Slack incoming webhook without a deadline, so a Slack endpoint that accepts the connection and stalls holds an event-processor slot with no upper bound: the helper only sets a deadline when asked to.",
			"pt-BR": "Cada publicação ou atualização de documento posta no webhook do Slack sem prazo, então um endpoint do Slack que aceita a conexão e trava segura uma vaga do processador de eventos sem limite de tempo: o helper só põe prazo quando alguém pede."
		}
	},
	{
		"repo": "medusajs/medusa",
		"rule": "fetch-timeout",
		"path": "packages/modules/providers/auth-google/src/services/google.ts",
		"line": 158,
		"permalink": "https://github.com/medusajs/medusa/blob/f3c5aa7df5454b2dce097a11da7f88ba5923e71c/packages/modules/providers/auth-google/src/services/google.ts#L158",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "      const response = await fetch(exchangeTokenUrl.toString(), {\r\n        method: \"POST\",\r\n      }).then((r) => {\r",
		"why": {
			"en": "The Google OAuth code exchange in the login callback has no deadline, so a slow token endpoint leaves the shopper's sign-in request hanging for minutes instead of returning an error.",
			"pt-BR": "A troca do código OAuth do Google no callback de login não tem prazo, então um endpoint de token lento deixa o login do cliente pendurado por minutos em vez de retornar erro."
		}
	},
	{
		"repo": "vercel/commerce",
		"rule": "fetch-timeout",
		"path": "lib/shopify/index.ts",
		"line": 85,
		"permalink": "https://github.com/vercel/commerce/blob/f7521d57d29f0eb3d23c1399cf9bb299d61fcd21/lib/shopify/index.ts#L85",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "const result = await fetch(endpoint, {\n  method: \"POST\",\n  headers: {\n    \"Content-Type\": \"application/json\",\n    \"X-Shopify-Storefront-Access-Token\": key,",
		"why": {
			"en": "Every storefront query goes through this call, so a stalled Shopify response holds the page render open until the platform kills it.",
			"pt-BR": "Toda consulta da loja passa por essa chamada, então uma resposta travada da Shopify segura a renderização da página até a plataforma matá-la."
		}
	},
	{
		"repo": "documenso/documenso",
		"rule": "fetch-timeout",
		"path": "packages/lib/server-only/captcha/verify-captcha.ts",
		"reported": "https://github.com/documenso/documenso/issues/3630",
		"line": 59,
		"permalink": "https://github.com/documenso/documenso/blob/209d454491eb30f1b91e01ae6a48316a81716257/packages/lib/server-only/captcha/verify-captcha.ts#L59",
		"gate": "server fetch() has no deadline — pass AbortSignal.timeout(...) or signal: so a hang dies fast; a slow peer is worse than a fast error",
		"snippet": "try {\n  response = await fetch(TURNSTILE_VERIFY_URL, {\n    method: 'POST',\n    headers: {\n      'Content-Type': 'application/x-www-form-urlencoded',",
		"why": {
			"en": "The catch around it handles network errors, but a request that hangs never throws, so the email and password sign-in waits with no upper bound.",
			"pt-BR": "O catch em volta trata erro de rede, mas uma requisição que trava nunca lança erro, então o login por e-mail e senha espera sem limite."
		}
	},
	{
		"repo": "documenso/documenso",
		"rule": "empty-catch",
		"path": "packages/lib/server-only/team/delete-team-email.ts",
		"reported": "https://github.com/documenso/documenso/issues/3630",
		"line": 99,
		"permalink": "https://github.com/documenso/documenso/blob/209d454491eb30f1b91e01ae6a48316a81716257/packages/lib/server-only/team/delete-team-email.ts#L99",
		"gate": "empty catch swallows the error — handle it, rethrow, or log with context; never fail silently",
		"snippet": "} catch (e) {\n  // Todo: Teams - Alert us.\n  // We don't want to prevent a user from revoking access because an email could not be sent.\n}",
		"why": {
			"en": "Skipping the email on purpose is fine, but nothing is logged, so a broken mail transport goes unnoticed; the TODO says so.",
			"pt-BR": "Pular o e-mail de propósito tudo bem, mas nada é registrado, então um transporte de e-mail quebrado passa despercebido; o TODO diz isso."
		}
	},
	{
		"repo": "vercel/ai-chatbot",
		"rule": "test-weakening",
		"path": "tests/e2e/chat.test.ts",
		"reported": "https://github.com/vercel/chatbot/pull/1566#issuecomment-7083643326",
		"line": 27,
		"permalink": "https://github.com/vercel/ai-chatbot/blob/a8989b522fa3672a2ae52f053105e40993b36ca1/tests/e2e/chat.test.ts#L27",
		"gate": "test body has no assertion (no expect/assert) — a test that asserts nothing proves nothing; assert real behavior, or suppress if the assertions live in an imported helper",
		"snippet": "test(\"can stop generation with stop button\", async ({ page }) => {\n  ...\n  await stopButton.click({ timeout: 5000 }).catch(() => {\n    // Generation may have finished before we could click\n  });",
		"why": {
			"en": "The test asserts nothing and swallows the click failure, so it passes whether or not the stop button works.",
			"pt-BR": "O teste não afirma nada e engole a falha do clique, então passa funcionando ou não o botão de parar."
		}
	},
	{
		"repo": "directus/directus",
		"rule": "test-weakening",
		"path": "api/src/services/payload.test.ts",
		"line": 764,
		"permalink": "https://github.com/directus/directus/blob/db8d476e87e74056c69d681671d875c2bc11e1a3/api/src/services/payload.test.ts#L764",
		"gate": "assertion compares a constant with itself and passes whatever the code does — assert the result of the code under test",
		"snippet": "test('Does nothing when aliasMap is empty', () => {\n  const payload = [ { id: 1, name: 'test' } ];\n  service.processJsonFunctionResults(payload, {});\n  expect(payload).toEqual(payload);\n});",
		"why": {
			"en": "processJsonFunctionResults mutates the payload in place, so comparing the payload with itself can never fail; the test named 'Does nothing' would stay green if the function started rewriting fields on an empty alias map.",
			"pt-BR": "processJsonFunctionResults altera o payload no próprio objeto, então comparar o payload com ele mesmo nunca falha; o teste chamado 'Does nothing' continuaria verde se a função passasse a reescrever campos com um alias map vazio."
		}
	},
];

// Repository facts as of 2026-11-22 (stars from the GitHub API), and for each pinned commit
// its date and the product release it follows, when one came out within 60 days before it.
export const repos: Record<string, { stars: number; about: Record<Lang, string> }> = {
	"calcom/cal.com": {
		"stars": 50309,
		"about": {
			"en": "Open-source scheduling, an alternative to Calendly",
			"pt-BR": "Agendamento open source, alternativa ao Calendly"
		}
	},
	"twentyhq/twenty": {
		"stars": 61329,
		"about": {
			"en": "Open-source CRM, an alternative to Salesforce",
			"pt-BR": "CRM open source, alternativa ao Salesforce"
		}
	},
	"medusajs/medusa": {
		"stars": 37369,
		"about": {
			"en": "Headless e-commerce platform in Node.js",
			"pt-BR": "Plataforma de e-commerce headless em Node.js"
		}
	},
	"dubinc/dub": {
		"stars": 25218,
		"about": {
			"en": "Link shortener and link attribution platform",
			"pt-BR": "Encurtador de links e plataforma de atribuição"
		}
	},
	"openstatusHQ/openstatus": {
		"stars": 9278,
		"about": {
			"en": "Uptime monitoring and status pages",
			"pt-BR": "Monitoramento de uptime e páginas de status"
		}
	},
	"outline/outline": {
		"stars": 41337,
		"about": {
			"en": "Team knowledge base and wiki",
			"pt-BR": "Base de conhecimento e wiki para equipes"
		}
	},
	"vercel/commerce": {
		"stars": 14309,
		"about": {
			"en": "Vercel's Next.js storefront template for Shopify",
			"pt-BR": "Template de loja em Next.js da Vercel para Shopify"
		}
	},
	"documenso/documenso": {
		"stars": 15868,
		"about": {
			"en": "Open-source document signing, an alternative to DocuSign",
			"pt-BR": "Assinatura de documentos open source, alternativa ao DocuSign"
		}
	},
	"vercel/ai-chatbot": {
		"stars": 21066,
		"about": {
			"en": "Vercel's Next.js AI chatbot template",
			"pt-BR": "Template de chatbot com IA em Next.js da Vercel"
		}
	},
	"microsoft/vscode": {
		"stars": 195786,
		"about": {
			"en": "Microsoft's open-source code editor",
			"pt-BR": "Editor de código aberto da Microsoft"
		}
	},
	"immich-app/immich": {
		"stars": 119873,
		"about": {
			"en": "Self-hosted photo and video backup",
			"pt-BR": "Backup próprio de fotos e vídeos"
		}
	},
	"openai/codex": {
		"stars": 136141,
		"about": {
			"en": "OpenAI's coding agent for the terminal",
			"pt-BR": "Agente de código da OpenAI no terminal"
		}
	},
	"google-gemini/gemini-cli": {
		"stars": 108999,
		"about": {
			"en": "Google's Gemini agent for the terminal",
			"pt-BR": "Agente Gemini do Google no terminal"
		}
	},
	"TryGhost/Ghost": {
		"stars": 55881,
		"about": {
			"en": "Publishing platform for newsletters and blogs",
			"pt-BR": "Plataforma de publicação para newsletters e blogs"
		}
	},
	"grafana/grafana": {
		"stars": 78040,
		"about": {
			"en": "Open observability dashboards and alerting",
			"pt-BR": "Dashboards e alertas de observabilidade abertos"
		}
	},
	"directus/directus": {
		"stars": 38624,
		"about": {
			"en": "Headless CMS and data platform over SQL",
			"pt-BR": "CMS headless e plataforma de dados sobre SQL"
		}
	}
};

export const commits: Record<string, { date: string; release: string | null }> = {
	"ae027bb70e694e2d2c44569f398d6cbcee0389b1": {
		"date": "2026-11-13",
		"release": null
	},
	"5e6ff7b86e10b1b47cd2cbaa4522d1b1dfb6fc48": {
		"date": "2026-11-22",
		"release": null
	},
	"f3c5aa7df5454b2dce097a11da7f88ba5923e71c": {
		"date": "2026-11-20",
		"release": "v2.23.0"
	},
	"6b463b4bdd9ed2fd9aa416f67b5b77d317b1471e": {
		"date": "2026-10-26",
		"release": null
	},
	"090709ad0a4c838215c321cf3d0cb76447cd4b5d": {
		"date": "2026-11-22",
		"release": null
	},
	"ee3c88bc14a6f1bf91ce5230272d0b6d5062db89": {
		"date": "2026-11-21",
		"release": "v1.13.0"
	},
	"f7521d57d29f0eb3d23c1399cf9bb299d61fcd21": {
		"date": "2026-10-19",
		"release": null
	},
	"209d454491eb30f1b91e01ae6a48316a81716257": {
		"date": "2026-11-17",
		"release": "v2.22.0"
	},
	"a8989b522fa3672a2ae52f053105e40993b36ca1": {
		"date": "2026-11-03",
		"release": null
	},
	"611b35ef9426aa923ab27590d0c2cecd4bc14baa": {
		"date": "2026-11-22",
		"release": "1.147.0"
	},
	"645d2b8fd1a426fa6e9d88fc238ab38172580c21": {
		"date": "2026-11-22",
		"release": "v3.4.2"
	},
	"ba1c17f9600a44d7dadb0b867690a9d936150e8d": {
		"date": "2026-11-22",
		"release": "rust-v0.171.0"
	},
	"eecccfcd5aff25de5e78135ca20f7abe3f566955": {
		"date": "2026-11-20",
		"release": "v0.70.0"
	},
	"613506b5c52a394525ccd76d60a939959e8aa5f3": {
		"date": "2026-11-21",
		"release": "v6.78.0"
	},
	"411e93f81172f74d490d52ec5bc88aad27468b72": {
		"date": "2026-11-22",
		"release": "v13.3.1"
	},
	"db8d476e87e74056c69d681671d875c2bc11e1a3": {
		"date": "2026-11-20",
		"release": "v12.7.0"
	}
};
