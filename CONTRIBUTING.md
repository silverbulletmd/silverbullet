So you're interested in helping out? That's great!

## The best contribution is a good issue

The most useful thing you can do for SilverBullet is to file a really good issue, not to send a pull request.

That may sound backwards, so here's why: With the advent of AI coding agents, writing code is cheap, however properly undertstanding and deeply reviewing it from unknown sources remains expensive/tricky. For every pull request not previously asked for means we first have to work out what problem it solves (if any), whether that's the right problem, whether this is the right fix for it, and how it fits with the rest of the codebase and with where SilverBullet is heading. More often than not, this takes longer than fixing the issue itself. A clear bug report with steps to reproduce, or a feature request that explains the problem behind it, saves time and usually gets your problem solved sooner.

So, please:

* **Found a bug?** File a [bug report](https://github.com/silverbulletmd/silverbullet/issues/new?template=bug_report.yml). The most valuable part is the smallest set of steps that reproduces it, ideally starting from an empty space.
* **Want a feature?** File a [feature request](https://github.com/silverbulletmd/silverbullet/issues/new?template=feature_request.yml). Start with the problem you're trying to solve, not just the solution you have in mind.
* **Have a question, or an idea that isn't fully formed?** Ask on the [community forum](https://community.silverbullet.md).
* **Want to extend SilverBullet yourself?** A lot can be built with Space Lua or a plug, without touching the core. Share it on the forum: that's a contribution too.

Screenshots are always appreciated.

## When a pull request is welcome

Pull requests are welcome in two cases:

1. **Small, obvious fixes:** typos, documentation improvements, small text tweaks, a one-line bug fix whose cause is clear. Just open the PR.
2. **Anything bigger, after we've agreed on it in an issue.** If an issue makes clear that I want the change but don't have time to build it myself, and you have the capacity to do it, say so in the issue. Once we've agreed on the approach, go ahead.

Pull requests for anything of significance that skip the issue step will likely be closed, however well-intentioned. That's not a judgement of the code.

### Using AI tools
Using an LLM to help write code is today's reality. However, this does not make sending me code you don't understand acceptable. You're expected to understand every line of your PR, to have run it, and to be able to answer questions about it. "The AI wrote it" will never be an acceptable reply.

## Before you open a PR

Run:

```bash
# Run all tests
make test
# Reformat all code
make fmt
```

This ensures that the basics work.