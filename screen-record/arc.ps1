param(
    [string]$InputDir = "",
    [string]$Name = "",
    [string]$Screen = ""
)

$ErrorActionPreference = "Stop"

Write-Host ""
Write-Host "=== Screenshot Archive Tool ===" -ForegroundColor Cyan
Write-Host ""

# ------------------------------------------------------------
# Configuration
# ------------------------------------------------------------

$VirtualFps = 25
$Crf = 30
$Preset = 4
$Gop = 600
$Timezone = "+08:00"

$RootDir = (Get-Location).Path

$Utf8 = New-Object System.Text.UTF8Encoding($false)

# ------------------------------------------------------------
# Check dependencies
# ------------------------------------------------------------

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    throw "ffmpeg was not found in PATH."
}

if (-not (Get-Command ffprobe -ErrorAction SilentlyContinue)) {
    throw "ffprobe was not found in PATH."
}

$Encoders = & ffmpeg -hide_banner -encoders 2>&1 | Out-String

if ($Encoders -notmatch "libsvtav1") {
    throw "Your FFmpeg does not support libsvtav1."
}

# ------------------------------------------------------------
# Ask input directory
# ------------------------------------------------------------

if ([string]::IsNullOrWhiteSpace($InputDir)) {
    $InputDir = Read-Host "Input directory [.\main]"

    if ([string]::IsNullOrWhiteSpace($InputDir)) {
        $InputDir = ".\main"
    }
}

if (-not (Test-Path -LiteralPath $InputDir -PathType Container)) {
    throw "Input directory does not exist: $InputDir"
}

$InputPath = (Resolve-Path -LiteralPath $InputDir).Path

# ------------------------------------------------------------
# Find JPG files
# ------------------------------------------------------------

$AllFiles = @(
    Get-ChildItem -LiteralPath $InputPath -File -Filter "*.jpg" |
        Sort-Object Name
)

if ($AllFiles.Count -eq 0) {
    throw "No JPG files found in: $InputPath"
}

# ------------------------------------------------------------
# Detect main / secondary screen
# ------------------------------------------------------------

$MainFiles = @(
    $AllFiles | Where-Object {
        $_.BaseName -match "_main$"
    }
)

$SecFiles = @(
    $AllFiles | Where-Object {
        $_.BaseName -match "_sec$"
    }
)

if ($MainFiles.Count -eq 0 -and $SecFiles.Count -eq 0) {
    throw "No files ending in _main.jpg or _sec.jpg were found."
}

if ([string]::IsNullOrWhiteSpace($Screen)) {

    if ($MainFiles.Count -gt 0 -and $SecFiles.Count -gt 0) {

        Write-Host "Both screens found:"
        Write-Host "  main: $($MainFiles.Count) files"
        Write-Host "  sec : $($SecFiles.Count) files"

        $Screen = Read-Host "Choose screen [main/sec] (default main)"

        if ([string]::IsNullOrWhiteSpace($Screen)) {
            $Screen = "main"
        }

    }
    elseif ($SecFiles.Count -gt 0) {
        $Screen = "sec"
    }
    else {
        $Screen = "main"
    }
}

$Screen = $Screen.ToLowerInvariant()

if ($Screen -notin @("main", "sec")) {
    throw "Invalid screen: $Screen"
}

if ($Screen -eq "main") {
    $Files = $MainFiles
    ${IndexFile} = "index.csv"
}
else {
    $Files = $SecFiles
    ${IndexFile} = "index_sec.csv"
}

if ($Files.Count -eq 0) {
    throw "No screenshots found for screen: $Screen"
}

$IndexPath = Join-Path $RootDir ${IndexFile}

Write-Host ""
Write-Host "Selected screen: $Screen"
Write-Host "Found $($Files.Count) screenshots."

# ------------------------------------------------------------
# Parse timestamp from filename
# ------------------------------------------------------------

function Get-ScreenshotDate {
    param(
        [System.IO.FileInfo]$File
    )

    $Pattern = '^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})_(main|sec)$'

    if ($File.BaseName -notmatch $Pattern) {
        throw "Invalid screenshot filename: $($File.Name)"
    }

    $TimestampText = $Matches[1]

    return [DateTime]::ParseExact(
        $TimestampText,
        "yyyy-MM-dd_HH-mm-ss",
        [System.Globalization.CultureInfo]::InvariantCulture
    )
}

$FirstDate = Get-ScreenshotDate $Files[0]
$LastDate = Get-ScreenshotDate $Files[$Files.Count - 1]

# ------------------------------------------------------------
# Ask archive name
# ------------------------------------------------------------

$DefaultName = $FirstDate.ToString("yyyy-MM")

if ($Screen -eq "sec") {
    $DefaultName += "-sec"
}

if ([string]::IsNullOrWhiteSpace($Name)) {
    $Name = Read-Host "Archive name [$DefaultName]"

    if ([string]::IsNullOrWhiteSpace($Name)) {
        $Name = $DefaultName
    }
}

$Name = $Name.Trim()

if ($Name.EndsWith(".mkv", [StringComparison]::OrdinalIgnoreCase)) {
    $Name = [IO.Path]::GetFileNameWithoutExtension($Name)
}

if ([string]::IsNullOrWhiteSpace($Name)) {
    throw "Archive name cannot be empty."
}

if ($Name.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0) {
    throw "Invalid archive filename."
}

$ArchiveFile = "$Name.mkv"

$VideoPath = Join-Path $RootDir $ArchiveFile
$TempVideoPath = Join-Path $RootDir "$Name.partial.mkv"

# Use a unique temporary concat list.
$ListPath = Join-Path $RootDir (
    "arc-" + [Guid]::NewGuid().ToString("N") + ".ffconcat"
)

# ------------------------------------------------------------
# Show configuration
# ------------------------------------------------------------

Write-Host ""
Write-Host "-----------------------------------------"
Write-Host "Input   : $InputPath"
Write-Host "Screen  : $Screen"
Write-Host "Images  : $($Files.Count)"
Write-Host "Name    : $ArchiveFile"
Write-Host "Index   : ${IndexFile}"
Write-Host "Start   : $FirstDate"
Write-Host "End     : $LastDate"
Write-Host "Codec   : AV1 / SVT-AV1"
Write-Host "CRF     : $Crf"
Write-Host "Preset  : $Preset"
Write-Host "GOP     : $Gop"
Write-Host "FPS     : $VirtualFps"
Write-Host "-----------------------------------------"
Write-Host ""

# ------------------------------------------------------------
# Check existing archive
# ------------------------------------------------------------

if (Test-Path -LiteralPath $VideoPath) {
    throw "Archive already exists: $VideoPath"
}

# ------------------------------------------------------------
# Build timestamp list
# ------------------------------------------------------------

$NewTimestamps =
    New-Object 'System.Collections.Generic.List[string]'

$BatchSet =
    New-Object 'System.Collections.Generic.HashSet[string]'

foreach ($File in $Files) {

    $Date = Get-ScreenshotDate $File

    $Timestamp = (
        $Date.ToString("yyyy-MM-dd'T'HH:mm:ss") +
        $Timezone
    )

    if (-not $BatchSet.Add($Timestamp)) {
        throw "Duplicate timestamp in input: $Timestamp"
    }

    $NewTimestamps.Add($Timestamp)
}

# ------------------------------------------------------------
# Validate existing permanent index
# ------------------------------------------------------------

if (Test-Path -LiteralPath $IndexPath) {

    Write-Host "Checking existing index..."

    $Reader = New-Object System.IO.StreamReader($IndexPath)

    $ExistingSet =
        New-Object 'System.Collections.Generic.HashSet[string]'

    try {

        $Header = $Reader.ReadLine()

        if ($Header -ne "timestamp") {
            throw "Invalid index schema. Expected: timestamp"
        }

        while ($null -ne ($Line = $Reader.ReadLine())) {

            if (-not [string]::IsNullOrWhiteSpace($Line)) {
                [void]$ExistingSet.Add($Line)
            }
        }

    }
    finally {
        $Reader.Dispose()
    }

    foreach ($Timestamp in $NewTimestamps) {

        if ($ExistingSet.Contains($Timestamp)) {
            throw "Timestamp already archived: $Timestamp"
        }
    }
}

# ------------------------------------------------------------
# Handle interrupted archive
# ------------------------------------------------------------

if (Test-Path -LiteralPath $TempVideoPath) {

    Write-Host "Previous partial archive found:"
    Write-Host $TempVideoPath

    $Answer = Read-Host "Delete partial file and restart? [y/N]"

    if ($Answer -ne "y") {
        throw "Cancelled. Existing partial file was preserved."
    }

    Remove-Item -LiteralPath $TempVideoPath -Force
}

# ------------------------------------------------------------
# Confirm
# ------------------------------------------------------------

$Answer = Read-Host "Start encoding? [Y/n]"

if ($Answer -eq "n") {
    Write-Host "Cancelled."
    return
}

# ------------------------------------------------------------
# Generate FFmpeg concat list
# ------------------------------------------------------------

$ListLines =
    New-Object 'System.Collections.Generic.List[string]'

$ListLines.Add("ffconcat version 1.0")

foreach ($File in $Files) {

    $Path = $File.FullName.Replace("\", "/")

    # Escape apostrophes for ffconcat syntax.
    $Path = $Path.Replace("'", "'\''")

    $ListLines.Add("file '$Path'")
}

[IO.File]::WriteAllLines(
    $ListPath,
    $ListLines,
    $Utf8
)

# ------------------------------------------------------------
# Encode and verify
# ------------------------------------------------------------

try {

    Write-Host ""
    Write-Host "Starting AV1 encoding..." -ForegroundColor Cyan
    Write-Host ""

    & ffmpeg `
        -hide_banner `
        -nostdin `
        -y `
        -f concat `
        -safe 0 `
        -i $ListPath `
        -map 0:v:0 `
        -vf "setpts=N/($VirtualFps*TB)" `
        -fps_mode passthrough `
        -c:v libsvtav1 `
        -preset $Preset `
        -crf $Crf `
        -g $Gop `
        -pix_fmt yuv420p10le `
        -svtav1-params "tune=0" `
        -an `
        $TempVideoPath

    if ($LASTEXITCODE -ne 0) {
        throw "FFmpeg encoding failed."
    }

    # --------------------------------------------------------
    # Verify frame count
    # --------------------------------------------------------

    Write-Host ""
    Write-Host "Checking frame count..."

    $FrameResult = & ffprobe `
        -v error `
        -count_frames `
        -select_streams v:0 `
        -show_entries stream=nb_read_frames `
        -of default=noprint_wrappers=1:nokey=1 `
        $TempVideoPath

    if ($LASTEXITCODE -ne 0) {
        throw "ffprobe failed."
    }

    $EncodedFrames = [int]($FrameResult | Select-Object -First 1)

    Write-Host "Source : $($Files.Count)"
    Write-Host "Encoded: $EncodedFrames"

    if ($EncodedFrames -ne $Files.Count) {
        throw "Frame count mismatch. Original JPG files are safe."
    }

    # --------------------------------------------------------
    # Verify full video decoding
    # --------------------------------------------------------

    Write-Host ""
    Write-Host "Verifying full video..."

    & ffmpeg `
        -hide_banner `
        -nostdin `
        -v error `
        -xerror `
        -i $TempVideoPath `
        -f null `
        -

    if ($LASTEXITCODE -ne 0) {
        throw "Full decode verification failed."
    }

    # --------------------------------------------------------
    # Promote temporary file
    # --------------------------------------------------------

    Move-Item `
        -LiteralPath $TempVideoPath `
        -Destination $VideoPath

    # --------------------------------------------------------
    # Append permanent timestamp index
    # --------------------------------------------------------

    if (-not (Test-Path -LiteralPath $IndexPath)) {

        [IO.File]::WriteAllText(
            $IndexPath,
            "timestamp`r`n",
            $Utf8
        )
    }

    [IO.File]::AppendAllLines(
        $IndexPath,
        $NewTimestamps,
        $Utf8
    )

    # --------------------------------------------------------
    # Result
    # --------------------------------------------------------

    $VideoSize = (Get-Item -LiteralPath $VideoPath).Length

    $VideoSizeGB = [Math]::Round(
        $VideoSize / 1GB,
        2
    )

    $Duration = [TimeSpan]::FromSeconds(
        $Files.Count / $VirtualFps
    )

    Write-Host ""
    Write-Host "========================================="
    Write-Host "Archive completed successfully!" -ForegroundColor Green
    Write-Host "========================================="
    Write-Host "Video      : $VideoPath"
    Write-Host "Index      : $IndexPath"
    Write-Host "Frames     : $EncodedFrames"
    Write-Host "Timestamps : $($NewTimestamps.Count)"
    Write-Host "Size       : $VideoSizeGB GB"
    Write-Host "Duration   : $Duration"
    Write-Host ""
    Write-Host "Original JPG files were NOT deleted."

}
finally {

    # Remove temporary concat list.
    if (Test-Path -LiteralPath $ListPath) {
        Remove-Item -LiteralPath $ListPath -Force
    }
}