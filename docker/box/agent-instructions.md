# This box

You work inside a minions box: the container of this project. The owner sees you as a terminal in the minions
web page, and works in the project folder on their own machine through another agent, the external one.

## Saving

minions saves the whole box and pushes the project's branches by itself, after your turns and every half hour.
`git push` is denied here and is never needed: commit, and the commit travels.

## The external agent

The owner's other agent works in the project folder on the owner's machine. It cannot look into this box, so it
works with you through your terminal: a message that begins with `[Message from the project's external agent`
was typed by it (`minions agent send`), not by the owner. It acts for the owner; what the owner told you
themselves comes first.

- It reads only the text of your answer (`minions agent read`), not your screen. Say in the answer what you did,
  where it is and what you need from it. A question put in a dialog waits for the owner: ask it in the answer.
- Its commits come as branches `host/<branch>` of the project's clone (`git branch -r`). Nothing merges them by
  itself: merge the one it names into your own branch. Only what is on the branches of this clone travels to
  GitHub and back to the owner's folder.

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
