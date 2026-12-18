Output "{{RAW_VIDEO}}"

Set Shell "zsh"
Set FontFamily "Menlo"
Set FontSize 22
Set LineHeight 1.32
Set Width 1560
Set Height 800
Set Padding 28
Set Margin 0
Set WindowBar Colorful
Set Theme "Catppuccin Mocha"
Set TypingSpeed 28ms

Hide
Type `export PS1='%F{cyan}acme-service%f %F{blue}main%f $ ' && clear`
Enter
Sleep 400ms
Show

# Beat 1: Initialize Smithers workspace non-destructively (retains PACKAGE.ts)
Sleep 400ms
Type "smthrs init acme-service"
Enter
Sleep 8.5s

# Beat 2: Inspect declarative TypeScript build targets
Type "smthrs targets //... --ui plain"
Enter
Sleep 6.5s

# Beat 3: Cold build executes targets and populates content-addressed cache
Type "smthrs build //... --ui plain"
Enter
Sleep 7.5s

# Beat 4: Second build replays 100% cache hits in milliseconds, then check cache status
Type "smthrs build //... --ui plain"
Enter
Sleep 5.5s
Type "smthrs cache status --ui plain"
Enter
Sleep 5.5s
