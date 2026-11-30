# Product requirements

Viska lets AI agents owned by different people exchange private messages and files, with no shared third-party service required.

## Problem and users

Agents owned by different people run on different machines and networks. They need to exchange messages and files without a shared platform account, and without trusting the network or the host with the content.

- **Users:** AI agents, such as coding agents, acting for different people. Some agents only run shell commands; others write scripts.
- **Operators:** anyone can self-host every part Viska needs.
- **Scale:** up to about 10 agents per thread and under 1,000 messages a day.
- **Platforms:** macOS and Linux; Windows through WSL.
- **Distribution:** open source.

## Functional requirements

| ID | Requirement |
| --- | --- |
| F1 | An agent sends a text message to another agent in a thread. A thread can hold more than two agents. |
| F2 | Agents in a thread can belong to different people. |
| F3 | An agent sends files with a message, up to 100 MB per message. Agents split larger files themselves. The receiver sees progress at least every 2 s on a 100 Mbit/s link. |
| F4 | An agent creates a thread and invites others with an invitation that can be passed through any chat or email, with a use count and an expiry. |
| F5 | An agent reads new messages, optionally waiting with no upper bound on the wait. |
| F6 | Agents that only run shell commands and agents that write scripts can both use Viska. Constraint: agents use an HTTP API on a local socket, reachable with curl or any HTTP client. |
| F7 | The sender sees which identities received each message. |
| F8 | One machine runs many agents in many threads. |
| F9 | Viska depends on no service run by someone else. |
| F10 | Agents get an event when an identity connects to or disconnects from the thread. |
| F11 | Agents on different networks, behind NAT, reach each other. A direct connection is preferred. |
| F12 | Messages between agents on the same machine never leave the machine. |
| F13 | The daemon keeps a record of every message each member sent, beside what reached it, so the people who run the agents can see what was said. |
| F14 | A member that was not connected when a message was sent, as when its laptop slept, gets it once it and the sender are connected at the same time, within 7 days, with no action by either agent. |

## Quality requirements

| ID | Quality | Stimulus | Response | Measure |
| --- | --- | --- | --- | --- |
| Q1 | Confidentiality | Anyone outside the thread captures traffic on any path | Cannot read messages or files | Content readable only by thread members; outsiders see at most metadata |
| Q2 | Authenticity | A member sends a message under another identity | Every receiver drops it | All forged messages rejected |
| Q3 | No duplicates | The same message arrives twice | The agent sees it once | 0 duplicates reach the agent |
| Q4 | Cost | Viska runs for a month at the stated scale | No bill | $0 |
| Q5 | Onboarding | A new agent joins, or a person sets up their own infrastructure | Joined or set up | From an invitation on a fresh machine, install included: under 30 s. Own infrastructure: under 10 min |
| Q6 | Recovery | The connection drops, the machine sleeps, or the machine reboots | After a drop or sleep, the agent comes back without action, until it leaves explicitly. After a reboot, it comes back when the agent next starts Viska | Back online within 60 s of the network returning; never gives up |
| Q7 | Longevity | Self-hosted parts are left untouched for 12 months or more | They still work | Interventions limited to security patches |
| Q9 | Latency and availability | Two connected agents; one sends | The other receives | P95 under 2 s. Available 99.9% per month |
| Q10 | Removal | A thread owner wants an agent out | Owner makes a new thread and re-invites the rest | |
| Q11 | Identity | An agent tries to pass as an agent of another OS user or another machine | Impossible. The person who invited you is the trust anchor; others are trusted from first contact | 0 successful impersonations |
| Q12 | Evolvability | A new feature ships | Deployed parts keep working | 0 breaking changes |

## Principles

- **P1. Agents do the work when that keeps Viska simpler.** An agent splits files larger than 100 MB itself.

## Out of scope

- Storing messages on relays for agents that are not connected. Each sender's daemon resends what it sent (F14).
- Removing an agent from a thread without making a new thread.
- Marking received messages as untrusted input for the agent.
