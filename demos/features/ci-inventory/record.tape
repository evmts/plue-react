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
Set TypingSpeed 30ms

Hide
Type `export PS1='%F{cyan}acme-payments%f %F{blue}main%f $ ' && clear`
Enter
Sleep 400ms
Show

# Beat 1: Static CI inventory (no untrusted repo code executed)
Sleep 400ms
Type "smithers-ci inventory"
Enter
Sleep 8.5s

# Beat 2: Drift check before onboarding
Type "smithers-ci apply --check"
Enter
Sleep 7.5s

# Beat 3: Generate Smithers CI workspace & GitHub Actions workflow
Type "smithers-ci apply"
Enter
Sleep 7.5s

# Beat 4: Verify zero drift
Type "smithers-ci apply --check"
Enter
Sleep 6.5s
