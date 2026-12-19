-- Review comments and questions about the selected code, saved to
-- .review/comments.md in the repo's main checkout (also for its worktrees), with
-- the branch they're about. The folder ignores itself. Claude works through the
-- open entries with /review-comments and replies there.
local M = {}

local FILE = ".review/comments.md"
local HEADER = [[
# Review comments

Written in Neovim (<leader>xc / <leader>xq), processed by Claude with /review-comments.
Each entry is `open` until Claude sets it to `resolved` (change made) or `answered` (question).
]]

local function git_toplevel(dir)
  local res = vim.system({ "git", "-C", dir, "rev-parse", "--show-toplevel" }, { text = true }):wait()
  return res.code == 0 and vim.trim(res.stdout) or nil
end

-- The repo, file and commit the current window shows: diffview and fugitive
-- windows can show a file at some commit (also in worktrees), others the working tree
local function location(bufnr)
  local ok, lib = pcall(require, "diffview.lib")
  local view = ok and lib.get_current_view()
  if view and view.cur_layout then
    local win = vim.api.nvim_get_current_win()
    for _, w in ipairs(view.cur_layout.windows or {}) do
      if w.id == win and w.file then
        local rev = w.file.rev
        local commit = rev and rev.type == 2 and rev.commit or nil -- RevType.COMMIT
        return w.file.adapter.ctx.toplevel, w.file.path, commit and commit:sub(1, 10)
      end
    end
  end
  local name = vim.api.nvim_buf_get_name(bufnr)
  local commit = nil
  if name:match("^fugitive://") then
    commit = (vim.fn.FugitiveParse(name)[1] or ""):match("^(%x+):")
    name = vim.fn.FugitiveReal(name)
  end
  local root = git_toplevel(vim.fn.fnamemodify(name, ":h"))
  if not root then
    return nil
  end
  return root, name:sub(#root + 2), commit and commit:sub(1, 10)
end

-- The main checkout of the repo whose worktree is <root> (<root> itself when it's
-- not a linked worktree), so comments survive deleting a worktree
local function main_checkout(root)
  local res = vim.system({ "git", "-C", root, "rev-parse", "--git-common-dir" }, { text = true }):wait()
  if res.code ~= 0 then
    return root
  end
  local git_dir = vim.trim(res.stdout)
  if git_dir:sub(1, 1) ~= "/" then
    git_dir = root .. "/" .. git_dir
  end
  return vim.fn.fnamemodify(vim.fs.normalize(git_dir), ":h")
end

local function review_root()
  local root = location(vim.api.nvim_get_current_buf()) or git_toplevel(vim.fn.getcwd())
  return root and main_checkout(root)
end

local function selected_range()
  local mode = vim.fn.mode()
  if mode == "v" or mode == "V" or mode == "\22" then
    local a, b = vim.fn.line("v"), vim.fn.line(".")
    vim.api.nvim_feedkeys(vim.keycode("<Esc>"), "nx", false)
    return math.min(a, b), math.max(a, b)
  end
  local l = vim.fn.line(".")
  return l, l
end

-- Creates .review/ (ignoring itself) and the comments file if needed
local function ensure_file(root)
  local dir = root .. "/.review"
  vim.fn.mkdir(dir, "p")
  if vim.fn.filereadable(dir .. "/.gitignore") == 0 then
    vim.fn.writefile({ "*" }, dir .. "/.gitignore")
  end
  local path = root .. "/" .. FILE
  if vim.fn.filereadable(path) == 0 then
    vim.fn.writefile(vim.split(vim.trim(HEADER), "\n"), path)
  end
  return path
end

local function next_id(lines)
  local max = 0
  for _, line in ipairs(lines) do
    local id = tonumber(line:match("^## #(%d+) "))
    if id and id > max then
      max = id
    end
  end
  return max + 1
end

local function save(kind, text, ctx)
  local path = ensure_file(ctx.main)
  local existing = vim.fn.readfile(path)
  local id = next_id(existing)
  local lines = ctx.first == ctx.last and tostring(ctx.first) or (ctx.first .. "-" .. ctx.last)
  local at = ctx.commit and (" @ " .. ctx.commit) or ""
  local entry = {
    "",
    string.format("## #%d %s · %s:%s%s · %s · open", id, kind, ctx.path, lines, at, ctx.branch),
    "",
    "```" .. ctx.ft,
  }
  vim.list_extend(entry, ctx.code)
  table.insert(entry, "```")
  table.insert(entry, "")
  vim.list_extend(entry, vim.split(text, "\n"))
  vim.fn.writefile(entry, path, "a")
  vim.cmd("checktime")
  vim.notify(string.format("Saved %s #%d to %s", kind, id, FILE))
end

-- A floating window to write a (multi-line) comment in, like fugitive's commit
-- message buffer: :w keeps the text, closing the buffer then saves the comment.
-- Closing without writing (:q!) or with an empty buffer saves nothing.
local function compose(title, on_submit)
  local buf = vim.api.nvim_create_buf(false, false)
  vim.api.nvim_buf_set_name(buf, "review-comment://" .. buf)
  vim.bo[buf].buftype = "acwrite"
  vim.bo[buf].bufhidden = "wipe"
  vim.bo[buf].swapfile = false
  vim.bo[buf].filetype = "markdown"
  local width = math.min(90, math.floor(vim.o.columns * 0.7))
  local win = vim.api.nvim_open_win(buf, true, {
    relative = "cursor",
    row = 1,
    col = 0,
    width = width,
    height = 6,
    border = "rounded",
    title = " " .. title .. " ",
  })
  vim.wo[win].wrap = true

  local written = nil
  vim.api.nvim_create_autocmd("BufWriteCmd", {
    buffer = buf,
    callback = function()
      written = vim.trim(table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n"))
      vim.bo[buf].modified = false
    end,
  })
  vim.api.nvim_create_autocmd("BufWipeout", {
    buffer = buf,
    once = true,
    callback = function()
      if written and written ~= "" then
        vim.schedule(function()
          on_submit(written)
        end)
      end
    end,
  })
  vim.cmd.startinsert()
end

-- kind: "change" (Claude should change the code) or "question" (only answer)
function M.comment(kind)
  local bufnr = vim.api.nvim_get_current_buf()
  local first, last = selected_range()
  local root, path, commit = location(bufnr)
  if not root then
    vim.notify("Not in a git repo", vim.log.levels.WARN)
    return
  end
  -- Claude handles a comment in whichever checkout has its branch checked out
  local res = vim.system({ "git", "-C", root, "branch", "--show-current" }, { text = true }):wait()
  local branch = vim.trim(res.stdout or "")
  if branch == "" then
    vim.notify("Detached HEAD: check out a branch to comment on it", vim.log.levels.WARN)
    return
  end
  local ctx = {
    main = main_checkout(root),
    branch = branch,
    path = path, -- relative to the repo top, the same in every checkout
    commit = commit,
    first = first,
    last = last,
    ft = vim.bo[bufnr].filetype,
    code = vim.api.nvim_buf_get_lines(bufnr, first - 1, last, false),
  }
  local title = (kind == "question" and "Question" or "Change request")
    .. " · "
    .. vim.fn.fnamemodify(path, ":t")
    .. " · "
    .. branch
  compose(title, function(text)
    save(kind, text, ctx)
  end)
end

-- Opens the comments file of the current repo, in a new tab when in diffview
function M.open_comments()
  local root = review_root()
  if not root then
    vim.notify("Not in a git repo", vim.log.levels.WARN)
    return
  end
  local path = ensure_file(root)
  local ok, lib = pcall(require, "diffview.lib")
  if ok and lib.get_current_view() then
    vim.cmd.tabedit(vim.fn.fnameescape(path))
  else
    vim.cmd.split(vim.fn.fnameescape(path))
  end
end

-- Lists the last <count> commits in diffview, each with its own diff
function M.history_last_commits()
  vim.cmd("DiffviewFileHistory --range=HEAD~" .. vim.v.count1 .. "..HEAD")
end

-- Opens one combined diff of the last <count> commits (and uncommitted changes)
function M.diff_last_commits()
  vim.cmd("DiffviewOpen HEAD~" .. vim.v.count1)
end

-- Opens diffview for everything on this branch since it left dev (or main)
function M.diff_branch()
  for _, base in ipairs { "origin/dev", "origin/main", "origin/master" } do
    local mb = vim.fn.systemlist { "git", "merge-base", "HEAD", base }
    if vim.v.shell_error == 0 and mb[1] then
      vim.cmd("DiffviewOpen " .. mb[1])
      return
    end
  end
  vim.notify("No origin/dev, origin/main or origin/master to compare with", vim.log.levels.WARN)
end

-- In diffview, focuses the file panel (1), the old side (2) or the new side (3)
-- if it's open. Returns false outside diffview.
function M.focus_diffview_window(i)
  local ok, lib = pcall(require, "diffview.lib")
  local view = ok and lib.get_current_view()
  if not view then
    return false
  end
  if i == 1 then
    if view.panel and view.panel:is_open() then
      view.panel:focus()
    end
  else
    local win = view.cur_layout and view.cur_layout[i == 2 and "a" or "b"]
    if win and win:is_valid() then
      win:focus()
    end
  end
  return true
end

function M.setup()
  local map = vim.keymap.set
  map({ "n", "x" }, "<leader>xc", function()
    M.comment("change")
  end, { desc = "review: request a [c]hange to the selection" })
  map({ "n", "x" }, "<leader>xq", function()
    M.comment("question")
  end, { desc = "review: ask a [q]uestion about the selection" })
  map("n", "<leader>xo", M.open_comments, { desc = "review: [o]pen comments file" })
  map("n", "<leader>gv", M.history_last_commits, { desc = "[g]it diff[v]iew of last [count] commits, one by one" })
  map("n", "<leader>gV", M.diff_last_commits, { desc = "[g]it diff[V]iew of last [count] commits, combined" })
  map("n", "<leader>gm", M.diff_branch, { desc = "[g]it diffview of branch since [m]erge-base" })
end

return M
