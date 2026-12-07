---
description: "Custom CSS for the editor, defined in space-style code blocks."
tags: customization glossary
references:
- plugs/index/space_style.ts
- client/space_style.ts
---
Space Style is [[Reference/Space Lua]]’s stylish sibling. It enables you to add your own styling to SilverBullet with `space-style` [[Markdown/Fenced Code Block]]. Like `space-lua`, a `space-style` block only applies when it’s on a [[Library Page]]: a page under `Library/`. A block on any other page is shown but not applied, and gets a lint warning. The examples on this page are inert for that reason.

Space Styles can be used to achieve various things, such as setting wider page widths or adjusting the colors of the theme you use. To write a theme of your own, or to adjust only some themes, see [[Reference/Theming]]. To pick fonts, [[Reference/Theming/Fonts]] in Configuration is the easier route; a Space Style that sets a font variable wins over it.

To apply the updated styles, either reload the client or run the ${widgets.commandButton("System: Reload")} command.

Most styling is done by setting variables: [[Theming/Variables]] lists them all. When a variable doesn’t cover what you want, you can style elements directly. [[Theming/Selectors]] lists the selectors you can rely on; any other class may change between releases.

For example: modal backdrops (behind pickers, prompts and confirmations) are fully transparent by default. To bring back a dimmed backdrop, set `--modal-backdrop-color`:

```space-style
html {
  /*--modal-backdrop-color: rgba(0, 0, 0, 0.15);*/
}
html[data-sb-scheme="dark"] {
  /*--modal-backdrop-color: rgba(0, 0, 0, 0.45);*/
}
```

# Load order
You can tweak the CSS load order style by including a `/* priority: number */` comment:

```space-style
/* priority: 10 */
somestyle {

}
```

Styles load in the same order as [[Reference/Space Lua#Definition loading|Space Lua scripts]]: by priority, highest first, where a block without a priority counts as `0`. Blocks with the same priority load in page name order, and blocks on the same page load top to bottom. Later styles win when selectors are equally specific. The [[Workbench/Code/Styles|Space Style]] section of the [[Workbench/Code|Code]] tab shows the actual order.

# Tone colors
SilverBullet defines six tones as CSS variables, which themes adapt to their colors: `--tone-success`, `--tone-warning`, `--tone-danger`, `--tone-info`, `--tone-neutral` and `--tone-accent`. Each has a `-soft` variant for backgrounds (for example `--tone-danger-soft`). Your own styles can use them to stay readable in every theme:

```css
.overdue {
  color: var(--tone-danger);
  background: var(--tone-danger-soft);
}
```

# Tag Styling
You can add custom styles to a tag by leveraging the `data-tag-name` attribute, [CSS Attribute Selectors](https://developer.mozilla.org/en-US/docs/Web/CSS/Attribute_selectors) and custom [[Space Style]]’s. Every tag gets an attribute added to it called `data-tag-name` that is set to the tag name with the `#` symbol stripped out. So given the tag #my-cool-tag the `data-tag-name` attribute would look like:

    data-tag-name="my-cool-tag"

This allows us to do things like change the color of the #my-cool-tag
to have a purple background, limegreen text and bold font by adding the following [[Space Style]]:

```css
.sb-hashtag[data-tag-name="my-cool-tag"] {
  background: purple;
  color: limegreen;
  font-weight: bolder;
}
```

Additionally tags written using angle brackets, such as...

    #<my cool tag>

...can be styled via [[Space Style]] like this:
```css
.sb-hashtag[data-tag-name="my cool tag"] {
  background: purple;
  color: limegreen;
  font-weight: bolder;
}
```
# Line backgrounds and the selection
The editor draws the selection highlight in a layer underneath the lines of text. An opaque background on a line, for example one set on `.cm-line.sb-line-h2`, therefore hides the selection on that line, even though the text is still selected. Use a see-through color instead, for example by mixing it with `transparent`; SilverBullet’s default code block and frontmatter backgrounds are see-through for this reason:

```css
.cm-line.sb-line-h2 {
  /* "background: grey" would hide the selection */
  background-color: color-mix(in srgb, grey 25%, transparent);
}
```

The same applies when you change the `--editor-code-background-color`, `--editor-frontmatter-background-color` or `--editor-directive-background-color` variables.

# More examples
```space-style
html {
  /* Changes to every theme */
  /* Such as the accent color */
  /*--ui-accent-color: #464cfc;*/
}

html[data-sb-scheme="dark"] {
  /* Changes to dark themes only */
  /*--ui-accent-color: #464cfc;*/
}

html {
  /* Uncomment the next line to set the editor font to Courier */
  /* --editor-font: "Courier"; */
  /* Code, frontmatter and Lua expressions use their own font, see [[Fonts]] */
  /* --editor-monospace-font: "Courier"; */
  /* Uncomment the next line to set the editor width to 1400px */
  /* --editor-width: 1400px; */
}

/* Choose another header color */
html {
  /*--top-background-color: #eee;*/
}
/* Or modify the element directly */
#sb-top {
  /*background-color: #eee;*/
}

/* You can even change the appearance of buttons */
button {
  /* align-items: center;
  background-color: #fff;
  border-radius: 6px;
  box-shadow: transparent 0 0 0 3px,rgba(18, 18, 18, .1) 0 6px 20px;
  box-sizing: border-box;
  color: #121212;
  cursor: pointer;
  display: inline-flex;
  flex: 1 1 auto;
  font-family: Inter,sans-serif;
  font-size: 0.6rem;
  justify-content: center;
  line-height: 1;
  margin: 0.2rem;
  outline: none;
  padding: 0.3rem 0.4rem;
  text-align: center;
  text-decoration: none;
  transition: box-shadow .2s,-webkit-box-shadow .2s;
  white-space: nowrap;
  border: 0;
  user-select: none;
  -webkit-user-select: none;
  touch-action: manipulation; */
}

button:hover {
  /* box-shadow: #121212 0 0 0 3px, transparent 0 0 0 0; */
}

/* Add custom styling to a specific tag
--> Example Tag: #my-cool-tag */
.sb-hashtag[data-tag-name="my-cool-tag"] {
  /* background: purple;
  color: limegreen;
  font-weight: bolder; */
}
/* --> Example Tag with angle brackets: #<my cool tag> */
.sb-hashtag[data-tag-name="my cool tag"] {
  /* background: purple;
  color: limegreen;
  font-weight: bolder; */
}
/* Custom Styling to all tags */
.sb-hashtag[data-tag-name] {
  /* background: yellow;
  color: goldenrod;
  border: 2px dashed goldenrod; */
}
```

Another example can be found in [[Reference/Theming/Page Decorations#Use case: pimp my page]]
