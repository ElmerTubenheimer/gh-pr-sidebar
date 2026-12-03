# pr-panel – GitHub pull requests in a Claude Code side panel

Shows the pull requests that matter right now, next to the chat: the PR for the current branch, PRs waiting for your review, and your own – only from the repositories connected to the chat.

Click one to open it like on GitHub: merge status, checks, approvals and the formatted description, plus a Claude summary of the comments (open points first) and the diff, collapsible per file.

Comment (generally or on a line), reply to threads, resolve them, approve, request changes, edit the description – all right in the panel. Merging and closing need a confirmation, with a clear warning on red checks or conflicts.

Handled PRs disappear on their own and come back when new commits arrive.

**Requires** the GitHub CLI (`gh`), signed in. **Install** in Claude Code:

```
/plugin install pr-panel --marketplace ElmerTubenheimer/gh-pr-sidebar
```

In the desktop app: + next to the prompt → Plugins → Add marketplace `ElmerTubenheimer/gh-pr-sidebar` → Add plugin.

---

## Deutsch

Ein Mod für Claude Code, der ein Seitenfenster „Pull Requests“ öffnet. Er arbeitet über die installierte und angemeldete GitHub-CLI (`gh`) im Ordner der Session.

## Was er zeigt

- **Nur passende PRs:** zuerst die PR zum aktuellen Branch, dann offene PRs, die dein Review brauchen oder von dir stammen. Und zwar nur aus den Repos, mit denen der Chat arbeitet:
  - das Repo im Ordner der Session, oder, wenn der Ordner selbst keins ist, die Repos in seinen direkten Unterordnern
  - per `/add-dir` hinzugefügte Ordner
  - lokale Klone, in denen der Chat gearbeitet hat (Pfade in einem Klon, `git -C <ordner>`, `Set-Location <ordner>`). Repos, die in Befehlen nur erwähnt werden (`-R owner/repo`, github.com-Links), zählen nicht. Ebenso wenig Klone, die der Chat nur gelesen oder durchsucht hat, und Ordner unter `.claude` oder `AppData` (etwa installierte Plugins).

  So sieht jeder Chat seine eigenen Code-Repos und ein gemeinsames Abstimmungs-Repo, sobald er damit gearbeitet hat.
- **Abgearbeitet:** Gemergte und geschlossene PRs verschwinden. Ebenso PRs, bei denen dein letztes Approve oder Request changes auf dem aktuellen Stand liegt. Kommen neue Commits oder wird dein Review erneut angefragt, erscheinen sie wieder.
- **Automatisch aktuell:** Die Liste lädt neu, wenn sich Branch oder Commit ändern. Den Stand der PRs holt der Mod alle 90 s neu, dazu gibt es einen Knopf „Neu laden“.
- **Detailansicht wie auf GitHub:** oben der Merge-Kasten mit Status („Bereit zum Mergen“, „Konflikte“, „Checks laufen noch“ …), aufklappbaren Feldern für Checks, Kommentare und Approvals und dem Merge-Knopf. Darunter die Beschreibung als Karte, direkt bearbeitbar (✎, ebenso der Titel), eine Zusammenfassung der Kommentare durch Claude (offene Punkte zuerst), die Review-Threads und der Diff, pro Datei einklappbar.

## Aktionen

Allgemeiner Kommentar, Kommentar an einer Diff-Zeile, Antworten auf Threads, Threads als erledigt markieren, Approve, Request changes, Merge (standardmäßig Squash, andere Methoden wählbar, soweit das Repo sie erlaubt) und PR schließen. Merge und Schließen laufen erst nach einer Bestätigung. Rote oder laufende Checks und Konflikte werden dabei deutlich gewarnt. Nichts wird ohne Klick ausgeführt.

## Voraussetzungen

- Claude Code
- GitHub-CLI `gh`, angemeldet (`gh auth login`)

## Installation

Im Prompt einer Terminal-Session von Claude Code:

```
/plugin install pr-panel --marketplace ElmerTubenheimer/gh-pr-sidebar
```

Dann `y`, um den Marketplace hinzuzufügen, und einen Geltungsbereich wählen.

Aus einer Shell:

```
claude plugin install pr-panel --marketplace ElmerTubenheimer/gh-pr-sidebar
```

In der Desktop-App, wo `/plugin` nicht läuft: auf das + neben dem Eingabefeld klicken, dann Plugins, dann Add marketplace mit `ElmerTubenheimer/gh-pr-sidebar`, dann Add plugin.

## Benutzung

Das Fenster öffnet sich beim Start einer Session von selbst, sofern genug Platz ist. Sonst öffnet `/prs` es.

## Lizenz

MIT, siehe [LICENSE](LICENSE).
