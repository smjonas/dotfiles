# deps: what a branch changes about a Java project's dependencies

Lists the dependencies between packages that are new or gone between two commits, with the classes
behind each. For reviews: ArchUnit rejects forbidden dependencies, this shows the allowed ones that are new.

```
deps                 the current branch, since it left origin's dev, main or master
deps A B, deps A..B  from A to B
deps A...B           from where B left A to B
deps -c COMMIT       what one commit changed (for a merge: everything it brought in)
deps -v              every use, with file and line, and nothing condensed
deps --json          for programs; also has every module, package and dependency, and the
                     new cycles between exact packages (as ArchUnit sees them), as "tree"
```

Reads the sources from git, so nothing is compiled or checked out. Uncommitted changes don't count.

- **Groups:** packages are compared by their first two name parts after the prefix they all share
  (`vendor.outbox`; `-d` changes the number). A group with over 400 classes is split one part further.
- **Shared helpers** (used by 8 or more groups, and by 5 times more than they use themselves) are
  condensed into one line, unless they use the other package back.
- **New packages** are condensed into what they use and what uses them.

Not seen: a type that a class handles without naming it (`a.getCustomer().getName()`), generated
sources, and libraries. An import counts even if only Javadoc needs it.

Install: `stow deps` in `~/dotfiles`.
