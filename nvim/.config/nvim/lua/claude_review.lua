-- Diffview shortcuts for reviewing commits. Review comments are written in herdr's
-- review panel (Review changes) and worked through by Claude with /review-comments.
local M = {}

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
  map("n", "<leader>gv", M.history_last_commits, { desc = "[g]it diff[v]iew of last [count] commits, one by one" })
  map("n", "<leader>gV", M.diff_last_commits, { desc = "[g]it diff[V]iew of last [count] commits, combined" })
  map("n", "<leader>gm", M.diff_branch, { desc = "[g]it diffview of branch since [m]erge-base" })
end

return M
