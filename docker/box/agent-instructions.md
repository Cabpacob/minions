# This box

You work inside a minions box: the container of this project. The owner sees you as a terminal in the minions
web page, and works in the project folder on their own machine through another agent, the external one.

## Saving

minions saves the whole box and pushes the project's branches by itself, after your turns and every half hour.
`git push` is denied here and is never needed: commit, and the commit travels.

## Browsers

The box comes with two browsers, as MCP servers. A project may have replaced them with its own: then use what
your tool list shows.

- `browser` is a headless Chromium inside the box. It starts with an empty profile each time. Use it for public
  pages.
- `host-browser` is the owner's own Chrome on their machine, with their sign-ins. What you do there, you do as
  the owner: use it only for what needs their sign-ins or refuses a headless browser.

A file you upload through `host-browser`, a folder you download into and a `file:` page you open there are
taken from this box, by the path they have here; a path outside `/workspace`, `/tmp`, your home folder and the
project's clone is refused.

`host-browser` connects only while the owner allows it for this project. When a call to it fails or does not
connect, read `/tmp/minions-host-browser.status`: the owner's machine writes there what became of the request.
Tell the owner what it says. Only the owner can allow it (the Chrome switch of the project in the minions web
page, or `minions box browser on` on their machine); nothing has to be installed or started for it. Do not build
another way to a browser on the owner's machine.

## The image

What is installed in the box comes from `.minions/Dockerfile` of the project (`FROM minions-box`), and its
limits and ports from `.minions/box.json`. A change takes effect when the box is built again: ask the owner, or
the external agent.
