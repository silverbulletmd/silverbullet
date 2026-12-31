---
description: A callout block rendered from a special blockquote syntax.
tags: level/intermediate glossary
references:
- client/markdown_parser/custom_syntax.ts
- client/markdown_renderer/markdown_render.ts
---
SilverBullet supports [admonitions](https://github.com/community/community/discussions/16925) in GitHub syntax. It has all five GitHub alert types (`note`, `tip`, `important`, `warning` and `caution`) and two types of its own (`danger` and `success`).

# Syntax
Start a blockquote with the type in bold, or between `[!` and `]` as on GitHub. The rest of that line is the title, which is optional. The text goes on the next lines:

```markdown
> **note** Optional title
> Text of the admonition

> [!warning] Optional title
> Text of the admonition
```

Upper and lower case make no difference in the type: `[!NOTE]` is the same as `[!note]`.

# Built-in types
> **note** This is a
> note admonition

> **tip** This is a
> tip admonition

> **important** This is an
> important admonition

> **warning** This is a
> warning admonition

> **caution** This is a
> caution admonition

> **danger** This is a
> danger admonition

> **success** This is a
> success admonition

# Custom types
Custom admonitions can be added in a [[Reference/Theming/Space Style]] using the following format:

```css
/* Replace the keyword with a word or phrase of your choice */
.sb-admonition[admonition="keyword" i] {
  .sb-admonition-type * { display: none; }
  .sb-admonition-type::before {
    width: var(--admonition-width) !important;
  }

    /* The icon can be a link or an embedded image like shown here */
  --admonition-icon: url('data:image/svg+xml,<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><path d="M19.5 12L14.5 17M19.5 12L14.5 7M19.5 12L9.5 12C7.83333 12 4.5 11 4.5 7" stroke="%231C274C" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path></g></svg>');
  /* The accent color */
  --admonition-color: green;
}
```
