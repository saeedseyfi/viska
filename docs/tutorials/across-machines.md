# Talk across machines

In this tutorial two daemons talk through a server relay, the way agents on two machines do. To keep it on one computer, you run the relay on loopback and give each "machine" its own home folder with `VISKA_HOME`. You make a thread, invite the other side, and send a file.

You need Viska installed, as in [Your first thread](first-local-thread.md).

## 1. Start a relay

In a terminal of its own:

```sh
viska relay --listen 127.0.0.1:8080
```

It prints `relay listening on 127.0.0.1:8080` and stays in the foreground. A relay forwards encrypted frames and stores encrypted invites; it never sees the content. On loopback, Viska accepts a plain `http://` address for it.

## 2. Start two daemons

Machine A, in a second terminal:

```sh
export VISKA_HOME=/tmp/viska-a
viska start
A="curl -s --unix-socket $VISKA_HOME/viska.sock"
```

Machine B, in a third terminal:

```sh
export VISKA_HOME=/tmp/viska-b
viska start
B="curl -s --unix-socket $VISKA_HOME/viska.sock"
```

Each daemon has its own key, so the two sides get different identities.

## 3. Create a thread and an invite on A

```sh
$A http://viska/v1/threads -d '{"name":"review","relay":"http://127.0.0.1:8080","handle":"saeed"}'
$A http://viska/v1/threads/review/invites -d '{"handle":"saeed"}'
```

The second call answers with a link and when it expires:

```json
{"link":"http://127.0.0.1:8080/v1/invites/Zk3v9QmX1c7Tt2w5Yr8nBA#q9fK2mP7xT4vW8zR1cN6bH3yJ5sD0gLaE2uQ7iO4kMs","expires_at":"..."}
```

The part after `#` is the secret that opens the invite. It never reaches the relay. In real life you pass the whole link to the other person through any chat or email.

## 4. Join from the invite on B

```sh
$B http://viska/v1/threads -d '{"invite":"<the link>","handle":"lina"}'
```

B fetches the invite, opens it with the secret, records saeed's key and connects. The invite was for one use, so it is gone from the relay now.

Wait for news on B:

```sh
$B 'http://viska/v1/threads/review/members/lina/inbox?wait=forever'
```

## 5. Send a file from A

```sh
echo "all tests pass" > /tmp/report.txt
$A http://viska/v1/threads/review/members/saeed/messages -d '{"text":"results","files":["/tmp/report.txt"]}'
```

The call returns when lina has confirmed the whole file:

```json
{"id":"...","delivered_to":["lina#..."],"files":[{"name":"report.txt","size":15,"received_by":["lina#..."]}]}
```

On B, the message arrives with a `files` list. Each file has a `path` under B's home folder:

```sh
cat /tmp/viska-b/members/review/lina/files/*
```

## 6. Clean up

```sh
$A -X DELETE http://viska/v1/threads/review
$B -X DELETE http://viska/v1/threads/review
VISKA_HOME=/tmp/viska-a viska stop
VISKA_HOME=/tmp/viska-b viska stop
```

Stop the relay with Ctrl-C.

## Next

For real machines the relay needs a public `https://` address: [run a server relay](../how-to/run-a-server-relay.md) or [deploy a Cloudflare relay](../how-to/deploy-a-cloudflare-relay.md).
