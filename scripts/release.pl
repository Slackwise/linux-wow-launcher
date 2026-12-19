#!/usr/bin/env perl
use strict;
use warnings;
use FindBin;
use JSON::PP qw(decode_json);

chdir "$FindBin::Bin/.." or die "Cannot enter repository: $!\n";
$| = 1;
my $repo = 'Slackwise/linux-wow-launcher';
my $api = "https://api.github.com/repos/$repo";
my $bump = @ARGV == 1 && $ARGV[0] eq '--bump';
die "Usage: perl scripts/release.pl [--bump]\n" if @ARGV && !$bump;

sub output {
    my (@command) = @_;
    open my $pipe, '-|', @command or die "Cannot run $command[0]: $!\n";
    local $/;
    my $text = <$pipe> // '';
    close $pipe or die "Command failed: $command[0]\n";
    return $text;
}

sub git {
    my $text = output('git', @_);
    $text =~ s/\s+\z//;
    return $text;
}

sub api_get {
    my ($url) = @_;
    my $response = output('curl', '--silent', '--show-error', '--location',
        '--header', 'Accept: application/vnd.github+json',
        '--header', 'X-GitHub-Api-Version: 2022-11-28',
        '--write-out', "\n%{http_code}", $url);
    $response =~ s/\n([0-9]{3})\z// or die "Invalid GitHub API response.\n";
    my $status = $1;
    my $data = eval { decode_json($response) };
    die "Invalid GitHub API JSON (HTTP $status).\n" if $@ || ref($data) ne 'HASH';
    return ($status, $data);
}

sub latest_version {
    my ($status, $data) = api_get("$api/releases/latest");
    if ($status eq '404') {
        my ($repo_status, $info) = api_get($api);
        die "Cannot confirm GitHub repository access (HTTP $repo_status).\n"
            unless $repo_status eq '200' && ($info->{full_name} // '') eq $repo;
        print "No published GitHub release found.\n";
        return '0';
    }
    die "GitHub release API failed (HTTP $status): " . ($data->{message} // 'unknown error') . "\n"
        unless $status eq '200';
    my $tag = $data->{tag_name} // '';
    die "Latest GitHub release has an invalid tag: $tag\n" unless $tag =~ /^v([1-9][0-9]*)$/;
    print "Latest GitHub release: $tag\n";
    return $1;
}

sub greater {
    my ($left, $right) = @_;
    return length($left) > length($right) ||
        (length($left) == length($right) && $left gt $right);
}

sub read_version {
    open my $file, '<', 'VERSION' or die "Cannot read VERSION: $!\n";
    local $/;
    my $version = <$file> // '';
    close $file or die "Cannot close VERSION: $!\n";
    $version =~ /\Av([1-9][0-9]*)\n\z/ or die "VERSION must contain a tag such as v1 followed by a newline.\n";
    return $1;
}

sub prompt_bump {
    my ($current, $latest) = @_;
    print "Current version: v$current. Enter a new integer version greater than v$current and v$latest: ";
    my $answer = <STDIN>;
    die "No version entered; nothing changed.\n" unless defined $answer;
    $answer =~ s/^\s+|\s+$//g;
    die "Version must be a positive integer greater than both current and latest.\n"
        unless $answer =~ /^[1-9][0-9]*$/ && greater($answer, $current) && greater($answer, $latest);
    open my $file, '>', 'VERSION' or die "Cannot write VERSION: $!\n";
    print {$file} "v$answer\n" or die "Cannot write VERSION: $!\n";
    close $file or die "Cannot close VERSION: $!\n";
    print "Updated VERSION to v$answer. Review and commit it before releasing.\n";
}

sub clean_tree {
    die "Commit or stash all changes, including VERSION, before releasing.\n"
        if length git('status', '--porcelain', '--untracked-files=normal');
}

my $current = read_version();
clean_tree() unless $bump;
my $latest = latest_version();
if ($bump || !greater($current, $latest)) {
    prompt_bump($current, $latest);
    exit($bump ? 0 : 1);
}

my $branch = git('symbolic-ref', '--quiet', '--short', 'HEAD');
die "Run the release from a development branch, not prod.\n" if $branch eq 'prod';
my $remote = git('config', '--get', 'remote.origin.url');
die "origin must point to github.com/$repo.\n"
    unless $remote =~ m{\A(?:git\@github\.com:|ssh://git\@github\.com/|https://github\.com/)\Q$repo\E(?:\.git)?/?\z};
my $tag = "v$current";
die "Local tag $tag already exists; choose a new version.\n" if length git('tag', '--list', $tag);
my $refs = git('ls-remote', '--refs', 'origin', 'refs/heads/prod', "refs/tags/$tag");
my $prod = '';
for my $line (split /\n/, $refs) {
    next unless length $line;
    $line =~ /\A([0-9a-f]{40,64})\s+(refs\/(?:heads\/prod|tags\/\Q$tag\E))\z/
        or die "Unexpected remote ref: $line\n";
    die "Remote tag $tag already exists; choose a new version.\n" if $2 eq "refs/tags/$tag";
    $prod = $1;
}
my $force = 0;
if (length $prod) {
    system('git', 'fetch', '--no-tags', 'origin', 'refs/heads/prod') == 0
        or die "Cannot fetch origin/prod.\n";
    system('git', 'merge-base', '--is-ancestor', $prod, 'HEAD');
    my $status = $? >> 8;
    die "Cannot compare origin/prod with HEAD.\n" if $? == -1 || ($? & 127) || $status > 1;
    $force = $status == 1;
}
my $commit = git('rev-parse', '--verify', 'HEAD^{commit}');
print "\nRelease $tag at $commit from $branch to origin/prod.\n";
print "WARNING: origin/prod has diverged and its branch history will be overwritten; existing tags are not moved.\n" if $force;
print $force ? "Type 'overwrite prod' to continue: " : "Publish this release? [y/N]: ";
my $answer = <STDIN> // '';
$answer =~ s/^\s+|\s+$//g;
die "Release cancelled; no tag or branch was changed.\n"
    unless $force ? $answer eq 'overwrite prod' : $answer =~ /\A(?:y|yes)\z/i;
clean_tree();
die "HEAD changed; rerun the release.\n" unless git('rev-parse', '--verify', 'HEAD^{commit}') eq $commit;
die "A newer GitHub release was published; rerun the release.\n" unless greater($current, latest_version());
system('git', 'tag', '-a', $tag, '-m', "Release $tag", $commit) == 0 or die "Could not create $tag.\n";
my $lease = "--force-with-lease=refs/heads/prod:$prod";
if (system('git', 'push', '--atomic', $lease, 'origin',
    "$commit:refs/heads/prod", "refs/tags/$tag:refs/tags/$tag") != 0) {
    die "Push failed. Local tag $tag remains; inspect origin before removing it and retrying.\n";
}
print "Pushed $tag and origin/prod. GitHub Actions will validate and publish the release.\n";
