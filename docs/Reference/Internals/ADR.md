Important [[Architecture]] decisions for SilverBullet are captured as [Architecture Decision Records](https://adr.github.io/) (template: [[^Library/Page Templates/ADR]]). Quietly also a showcase for how to use SilverBullet for [docs-as-code](https://silverbullet.md/docs-as-code).

# Stats
${query[[
  from p = index.pages("adr")
  group by p.status
  order by key
  select template.new[==[* ${status}: ${count}
]==]({status = key, count = #group})
]]}

# Active decisions
<!--#lua query[[
  from p = index.pages("adr")
  where p.status == "proposed" or p.status == "accepted"
  order by p.date desc, p.name
  select template.new[==[* [[${name}|${name:match("[^/]+$")}]] — ${status}, ${date}, Owner: ${owner}
]==](p)
]] -->
* [[ADR/012 Space Lua and Style Lives in Library|012 Space Lua and Style Lives in Library]] — accepted, 2026-11-09, Owner: [[Zef Hemel]]
* [[ADR/013 Server-Side Search|013 Server-Side Search]] — accepted, 2026-11-03, Owner: [[Zef Hemel]]
* [[ADR/011 Link Resolution by Name|011 Link Resolution by Name]] — accepted, 2026-08-24, Owner: [[Zef Hemel]]
* [[ADR/010 Rust Backend|010 Rust Backend]] — accepted, 2026-06-16, Owner: [[Zef Hemel]]
* [[ADR/009 Client Build Toolchain|009 Client Build Toolchain]] — accepted, 2026-03-10, Owner: [[Zef Hemel]]
* [[ADR/007 Core Application Logic on the Client|007 Core Application Logic on the Client]] — accepted, 2025-08-29, Owner: [[Zef Hemel]]
* [[ADR/006 Space Lua Integrated Query|006 Space Lua Integrated Query]] — accepted, 2025-01-13, Owner: [[Zef Hemel]]
* [[ADR/005 Space Lua|005 Space Lua]] — accepted, 2024-10-03, Owner: [[Zef Hemel]]
* [[ADR/001 Offline-First PWA|001 Offline-First PWA]] — accepted, 2022-04-06, Owner: [[Zef Hemel]]
* [[ADR/002 Sync Engine|002 Sync Engine]] — accepted, 2022-04-06, Owner: [[Zef Hemel]]
* [[ADR/003 Indexed Object Graph|003 Indexed Object Graph]] — accepted, 2022-04-06, Owner: [[Zef Hemel]]
<!--/lua-->

# Superseded & deprecated
<!--#lua query[[
  from p = index.pages("adr")
  where p.status == "superseded" or p.status == "deprecated"
  order by p.date desc, p.name
  select template.new[==[* [[${name}|${name:match("[^/]+$")}]] — ${status}, ${date}, Owner: ${owner}${supersededBy and (", Superseded by: " .. table.concat(supersededBy, ", ")) or ""}
]==](p)
]] -->
* [[ADR/008 Go Backend|008 Go Backend]] — superseded, 2025-09-19, Owner: [[Zef Hemel]], Superseded by: [[ADR/010 Rust Backend]]
* [[ADR/004 Federation|004 Federation]] — deprecated, 2023-07-04, Owner: [[Zef Hemel]]
<!--/lua-->

# Connections
Dynamically generated from ADR defined relationships. Dotted edges mark supersession, and superseded and deprecated ADRs are shaded. Click a node to open the ADR.

${pele.diagram(pele.relationGraph {
  pages = query[[from index.pages("adr")]],
  direction = "TD",
  color = "status",
} .. "\n  classDef superseded fill:#f3d3d3,color:#222\n  classDef deprecated fill:#e6e6e6,color:#222")}

# By status
${widgets.board(query[[
  from a = index.pages("adr")
  order by a.date desc, a.name desc
]], {
  stateKey = "adr-board",
  groupBy = "status",
  columns = {
    "proposed",
    "accepted",
    "superseded",
    "deprecated",
    { value = "rejected", collapsed = true },
  },
  subtitle = function(a)
    local num = (a.name:match("[^/]+$") or ""):match("^(%d+)")
    return num and ("ADR-" .. num) or ""
  end,
  title = function(a)
    return widget.markdown(markdown.link(a))
  end,
  fields = {
    { label = "Date", attribute = "date", editable = true },
    { label = "Owner", attribute = "owner", editable = true },
    { label = "Reviewed", attribute = "lastReviewed", editable = true },
    { label = "Superseded by", attribute = "supersededBy" },
  },
})}

# Decision history
${pele.diagram(pele.timeline{
  pages = query[[from index.pages("adr")]],
  title = "ADR decision history"
})}

