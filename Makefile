.PHONY: bump-bifrost check

# Usage: make bump-bifrost TAG=transports/vX.Y.Z (defaults to the newest stable tag)
bump-bifrost:
	scripts/bump-bifrost.sh $${TAG:-$$(scripts/latest-bifrost-tag.sh)}

# Usage: make check [PARTS="quota e2e"] (see scripts/check.sh --help)
check:
	scripts/check.sh $(PARTS)
