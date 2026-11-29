// A repository with no npm lockfile. Its module is fetched by the declared setup (go mod download),
// so the agent stage builds it from the shared module cache without any network.
package main

import (
	"fmt"

	"github.com/google/uuid"
)

func main() {
	fmt.Println(uuid.Nil.String())
}
