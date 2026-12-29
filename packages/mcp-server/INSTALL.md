# Add Boxel to your AI app

Boxel's connector lets an AI app such as Claude or ChatGPT read and change
the cards and files in your Boxel workspaces, as you. You add it to your app
by its URL:

```text
https://app.boxel.ai/mcp
```

Setting it up takes two steps in most apps:

1. **Add the connector** by its URL, then sign in to Boxel and approve the
   connection. Boxel asks you to approve reading, and writing if the app asks
   for it. The app then works with the workspaces your Boxel account can open.
2. **Install the `boxel-skills` plugin**, which teaches the model how to build
   cards: card definitions, queries, theming and the rules that keep a card
   working. It comes from the `cardstack-boxel` plugin marketplace, which is
   this repository, `cardstack/boxel`.

Without the plugin, the connector still works: it tells the model where to
start, and the model reads the same skills one at a time through the
connector's `boxel_docs` tool. The plugin makes them load sooner and more
reliably. ChatGPT on a personal plan can't install the skills plugin, so it
always works this way.

Pick your app:

- [claude.ai](#claudeai)
- [Claude Desktop](#claude-desktop)
- [ChatGPT](#chatgpt)
- [Claude Code](#claude-code)
- [Codex](#codex)

## claude.ai

**Add the connector.** Open this link while signed in to claude.ai. It opens
the custom connector form with Boxel's name and URL filled in:

```text
https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Boxel&connectorUrl=https%3A%2F%2Fapp.boxel.ai%2Fmcp
```

Select **Add**, then **Connect**, and sign in to Boxel in the window that
opens. To add it by hand instead, go to
[Customize > Connectors](https://claude.ai/customize/connectors), select
**+ Add**, then **Add custom connector**, and enter the URL above. On the Free
plan, Boxel takes your one custom connector.

On a **Team or Enterprise** plan, an Owner adds the connector for the
organization first:

1. Go to [Organization settings > Connectors](https://claude.ai/admin-settings/connectors)
   and select **Add**.
2. Hover over **Custom** and select **Web**.
3. Enter `https://app.boxel.ai/mcp`, check that the name reads **Boxel**, and
   keep the sign-in method Claude detects (OAuth). Select **Add**.

Each member then finds Boxel in
[Customize > Connectors](https://claude.ai/customize/connectors), marked
**Custom**, and selects **Connect** to sign in with their own Boxel account.

**Install the skills.**

1. Go to [Customize > Plugins](https://claude.ai/customize/plugins), select
   **Add**, then **Add marketplace**, and enter `cardstack/boxel`.
2. The marketplace lists `boxel-cli` and `boxel-skills`. Add **`boxel-skills`**.
   Skip `boxel-cli`: its skills drive the Boxel command-line tool on your own
   computer, which a chat can't run.

On a Team or Enterprise plan, an Owner decides whether members may add a
marketplace themselves. If **Add marketplace** isn't there, ask an Owner to
add `cardstack/boxel` in
[Organization settings > Plugins & skills](https://claude.ai/admin-settings/skills)
(**Marketplaces**, then **Sync from GitHub**) and make `boxel-skills`
available.

The connector and the plugin are saved to your Claude account, so Claude
Desktop has them too, and Claude Code loads both the next time you sign in
there.

## Claude Desktop

Claude Desktop uses your Claude account's connectors and plugins. If you set
Boxel up on claude.ai, it's already there. Otherwise, follow the
[claude.ai](#claudeai) steps in the desktop app: the same pages are under
**Customize** (or **Settings**) **> Connectors** and **Plugins**.

## ChatGPT

ChatGPT adds custom connectors on the web, not in the mobile app. OpenAI
documents them for Business, Enterprise and Edu plans. On Plus and Pro, look
for the option in step 1.

**Add the connector.**

1. Go to [Plugins](https://chatgpt.com/plugins), select the **+** button, then
   **Add custom MCP server**. If your account doesn't show it, turn on
   **Developer mode** in **Settings > Security and login**, then look again.
2. Name it **Boxel**. Under **Connection**, enter `https://app.boxel.ai/mcp`.
3. For authentication, choose **OAuth**.
4. Read the warning, select **I understand and want to continue**, then
   **Create as a plugin**, and sign in to Boxel when ChatGPT asks.
5. Install the new plugin, start a new chat, type `@` and choose **Boxel**.

On a **Business** plan, only admins and owners can add a custom MCP server.
On **Enterprise and Edu**, admins can also let selected members add one. An
admin can then publish Boxel for the workspace.

**Install the skills (Business and Enterprise).** An admin imports the
marketplace for the workspace:

1. In the [Admin console](https://admin.openai.com/), choose the workspace,
   open **Plugins**, select **Add**, then **Import marketplace**.
2. In **Source**, enter `https://github.com/cardstack/boxel`. Leave **Path**
   and **Branch** empty, and select **Import marketplace**.
3. Open **`boxel-skills`** and make it available or installed for your
   members. `boxel-cli` is for the Boxel command-line tool on a computer:
   leave it hidden unless your members use Codex.

On a personal plan, ChatGPT reads the skills through the connector's
`boxel_docs` tool instead.

## Claude Code

**Add the connector.** If you added Boxel on claude.ai, Claude Code already
has it when you're signed in with that account: skip this step, or Boxel's
tools show up twice. Otherwise, in a terminal:

```sh
claude mcp add --scope user --transport http boxel https://app.boxel.ai/mcp
```

`--scope user` makes Boxel available in every project, not only the folder
you ran it in. Then start Claude Code, run `/mcp`, choose **boxel**, and sign
in to Boxel in the browser that opens.

**Install the skills.** If you added `boxel-skills` on claude.ai, Claude Code
already has it as a synced plugin when you're signed in with that account:
don't install it again, or every skill loads twice. Otherwise, in a Claude
Code session:

```text
/plugin marketplace add cardstack/boxel
/plugin install boxel-skills@cardstack-boxel
```

Run `/reload-plugins`, or start Claude Code again, to load it. If you also
use the Boxel command-line tool, install `boxel-cli@cardstack-boxel` too: it
brings `boxel-skills` with it.

## Codex

**Add the connector.** In a terminal:

```sh
codex mcp add boxel --url https://app.boxel.ai/mcp
```

It opens your browser to sign in to Boxel, asking to read and write. If no
browser opens, or you want read-only access, sign in yourself and name what
to ask for:

```sh
codex mcp login boxel --scopes boxel:read
```

Use `--scopes boxel:read,boxel:write` to read and write.

The ChatGPT desktop app and the Codex IDE extension share this setup.

**Install the skills.**

```sh
codex plugin marketplace add cardstack/boxel
codex plugin add boxel-skills@cardstack-boxel
```

Start a new chat afterwards so Codex loads the skills.

## Check that it works

Ask your app:

> What Boxel workspaces do I have?

It calls the connector and lists your workspaces, each with its URL and
whether you can write there. To check the skills, ask it to make a small
card, such as a recipe card with a title and ingredients, in one of your
workspaces.

To disconnect, remove Boxel from your app's connector settings. Then, in
Boxel, open your account menu, choose **Connected apps**, and remove the app,
so its sign-in stops working too.
